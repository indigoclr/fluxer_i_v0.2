// SPDX-License-Identifier: AGPL-3.0-or-later

import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import type {DiscordVoiceState} from '@app/types/electron.d';
import {recordDebugAction, recordDebugError} from './debugLogger';
import {createJitterScheduler, type JitterScheduler} from './discordJitterCore.mjs';
import {loadStudioTrackConfigs, studioEngine} from './engine';

// Renderer side of Discord voice. The transport (bot gateway, voice
// gateway v8, UDP RTP, DAVE MLS, Opus) lives in the desktop main
// process (DiscordVoice.ts); this module owns the two audio ends:
//   send:    studio Master OUT PCM tap (the single visible chain)
//            -> Int16 stereo 20ms frames -> main-process Opus/DAVE/RTP
//   receive: main-process decoded PCM -> standard playback device
//            (default AudioContext destination, follows OS output)
// State is module-level so closing/reopening Discord mode never drops
// a live voice connection (same discipline as the login session).

export type {DiscordVoiceState};

const idleState: DiscordVoiceState = {
	phase: 'idle',
	guildId: null,
	channelId: null,
	selfId: null,
	selfMute: false,
	selfDeaf: false,
	daveReady: false,
	daveProtocolVersion: 0,
	members: [],
	txFrames: 0,
	rxFrames: 0,
	droppedFrames: 0,
	error: null,
};

let current: DiscordVoiceState = idleState;
const listeners = new Set<(state: DiscordVoiceState) => void>();
let wired = false;
let unsubscribePcm: (() => void) | null = null;
let startAudioEndsPromise: Promise<void> | null = null;
let audioEndsGeneration = 0;
const scheduledSources = new Map<string, Set<AudioBufferSourceNode>>();
let playbackCtx: AudioContext | null = null;
// Per-user adaptive jitter buffer (discordJitterCore.mjs): scheduling
// each frame 20ms out chopped on any arrival jitter over 20ms.
const jitterSchedulers = new Map<string, JitterScheduler>();

function emit(state: DiscordVoiceState): void {
	current = state;
	for (const listener of listeners) listener(state);
}

export function getDiscordVoiceState(): DiscordVoiceState {
	return current;
}

export function subscribeDiscordVoice(listener: (state: DiscordVoiceState) => void): () => void {
	listeners.add(listener);
	listener(current);
	wire();
	return () => listeners.delete(listener);
}

function wire(): void {
	if (wired) return;
	const api = getElectronAPI();
	if (!api?.onDiscordVoiceState) return;
	wired = true;
	api.onDiscordVoiceState((state) => {
		emit(state);
		if (state.phase === 'idle' || state.phase === 'error') stopAudioEnds();
	});
	api.onDiscordVoiceRecvPcm?.((frame) => playReceived(frame.userId, frame.buffer));
	void api.discordVoiceGetState?.().then((state) => {
		if (state) emit(state);
	});
}

async function startAudioEnds(): Promise<void> {
	// Single-flight: concurrent joins (double click / voice move) must
	// never create a second Master OUT subscription (double TX frames).
	if (startAudioEndsPromise) return startAudioEndsPromise;
	const generation = ++audioEndsGeneration;
	startAudioEndsPromise = (async () => {
	await studioEngine.ensurePreview(loadStudioTrackConfigs());
	if (generation !== audioEndsGeneration) return;
	studioEngine.setExternalMasterConsumer(true);
	if (!unsubscribePcm) {
		unsubscribePcm = await studioEngine.subscribeMasterPcm((frame) => {
			const api = getElectronAPI();
			if (!api?.discordVoiceSendPcm) return;
			const pcm = new Int16Array(frame.length);
			for (let i = 0; i < frame.length; i++) {
				const v = Math.max(-1, Math.min(1, frame[i]));
				pcm[i] = Math.round(v * 32767);
			}
			api.discordVoiceSendPcm(pcm.buffer as ArrayBuffer);
		});
	}
	if (!playbackCtx) playbackCtx = new AudioContext({sampleRate: 48000});
	await playbackCtx.resume();
	})().finally(() => { if (generation === audioEndsGeneration) startAudioEndsPromise = null; });
	return startAudioEndsPromise;
}

function stopAudioEnds(): void {
	audioEndsGeneration++;
	startAudioEndsPromise = null;
	for (const set of scheduledSources.values()) for (const src of set) { try { src.stop(); } catch {} }
	scheduledSources.clear();
	unsubscribePcm?.();
	unsubscribePcm = null;
	studioEngine.setExternalMasterConsumer(false);
	jitterSchedulers.clear();
}

function playReceived(userId: string, buffer: ArrayBuffer): void {
	if (current.selfDeaf) {
		jitterSchedulers.get(userId)?.invalidate();
		return;
	}
	if (!playbackCtx) playbackCtx = new AudioContext({sampleRate: 48000});
	const ctx = playbackCtx;
	void ctx.resume();
	const pcm = new Int16Array(buffer);
	const frames = Math.floor(pcm.length / 2);
	if (frames === 0) return;
	const audio = ctx.createBuffer(2, frames, 48000);
	const left = audio.getChannelData(0);
	const right = audio.getChannelData(1);
	for (let i = 0; i < frames; i++) {
		left[i] = pcm[i * 2] / 32768;
		right[i] = pcm[i * 2 + 1] / 32768;
	}
	const source = ctx.createBufferSource();
	source.buffer = audio;
	source.connect(ctx.destination);
	let scheduler = jitterSchedulers.get(userId);
	if (!scheduler) {
		scheduler = createJitterScheduler();
		jitterSchedulers.set(userId, scheduler);
	}
	const decision = scheduler.schedule(ctx.currentTime, frames / 48000);
	if (decision.resync) {
		// Cancel already-scheduled sources or old queue overlaps new.
		for (const src of scheduledSources.get(userId) ?? []) { try { src.stop(); } catch {} }
		scheduledSources.delete(userId);
	}
	source.playbackRate.value = decision.rate;
	if (!scheduledSources.has(userId)) scheduledSources.set(userId, new Set());
	scheduledSources.get(userId)!.add(source);
	source.onended = () => scheduledSources.get(userId)?.delete(source);
	source.start(decision.startS);
}

export async function joinDiscordVoice(args: {
	token: string;
	guildId: string;
	channelId: string;
}): Promise<DiscordVoiceState> {
	wire();
	const api = getElectronAPI();
	if (!api?.discordVoiceJoin) {
		throw new Error('Discordボイスはデスクトップ版でのみ利用できます');
	}
	emit({...current, phase: 'joining', guildId: args.guildId, channelId: args.channelId, error: null});
	try {
		await startAudioEnds();
		const state = await api.discordVoiceJoin({
			token: args.token,
			guildId: args.guildId,
			channelId: args.channelId,
			selfMute: current.selfMute,
			selfDeaf: current.selfDeaf,
		});
		emit(state);
		recordDebugAction(
			`Discordボイス参加: phase=${state.phase} dave=${state.daveProtocolVersion} members=${state.members.length}`,
		);
		return state;
	} catch (e) {
		stopAudioEnds();
		const message = e instanceof Error ? e.message : String(e);
		emit({...current, phase: 'error', error: message});
		recordDebugError('Discordボイス参加', e);
		throw e;
	}
}

export async function connectDiscordVoiceGateway(token: string, guildId?: string): Promise<void> {
	wire();
	const api = getElectronAPI();
	if (api?.discordVoiceConnectGateway) emit(await api.discordVoiceConnectGateway({token, guildId}));
}

export async function leaveDiscordVoice(): Promise<void> {
	const api = getElectronAPI();
	stopAudioEnds();
	if (api?.discordVoiceLeave) emit(await api.discordVoiceLeave());
	else emit({...idleState, selfMute: current.selfMute, selfDeaf: current.selfDeaf});
}

export async function setDiscordVoiceSelfState(args: {
	selfMute?: boolean;
	selfDeaf?: boolean;
}): Promise<void> {
	const api = getElectronAPI();
	if (api?.discordVoiceSetSelfState) emit(await api.discordVoiceSetSelfState(args));
	else emit({...current, ...args});
}

export async function disconnectDiscordVoice(): Promise<void> {
	const api = getElectronAPI();
	stopAudioEnds();
	if (api?.discordVoiceDisconnect) emit(await api.discordVoiceDisconnect());
	else emit(idleState);
}
