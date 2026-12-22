// SPDX-License-Identifier: AGPL-3.0-or-later

import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import type {DiscordVoiceState} from '@app/types/electron.d';
import {recordDebugAction, recordDebugError} from './debugLogger';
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
let playbackCtx: AudioContext | null = null;
const playbackNextTime = new Map<string, number>();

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
	// Master OUT must exist before frames can flow: build the preview
	// graph from the saved profile when no Fluxer call is publishing.
	await studioEngine.ensurePreview(loadStudioTrackConfigs());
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
}

function stopAudioEnds(): void {
	unsubscribePcm?.();
	unsubscribePcm = null;
	studioEngine.setExternalMasterConsumer(false);
	playbackNextTime.clear();
}

function playReceived(userId: string, buffer: ArrayBuffer): void {
	if (current.selfDeaf) return;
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
	const now = ctx.currentTime;
	const startAt = Math.max(now + 0.02, playbackNextTime.get(userId) ?? 0);
	// Resync instead of accumulating unbounded latency after a stall.
	const scheduled = startAt - now > 0.5 ? now + 0.02 : startAt;
	source.start(scheduled);
	playbackNextTime.set(userId, scheduled + frames / 48000);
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
