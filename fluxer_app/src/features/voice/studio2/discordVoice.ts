// SPDX-License-Identifier: AGPL-3.0-or-later

import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import type {DiscordVoiceState} from '@app/types/electron.d';
import {recordDebugAction, recordDebugError} from './debugLogger';
import {
	applyUserVolume,
	sanitizeUserVolumes,
	userVolumeOf,
	userVolumePercentToGain,
} from './callUiCore.mjs';
import {createJitterScheduler, type JitterScheduler} from './discordJitterCore.mjs';
import {loadStudioProfile, loadStudioTrackConfigs, studioEngine, updateStudioProfile} from './engine';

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
let joinGeneration = 0;
let joinInFlight: {key: string; promise: Promise<DiscordVoiceState>} | null = null;
let audioEndsGeneration = 0;
const scheduledSources = new Map<string, Set<AudioBufferSourceNode>>();
let playbackCtx: AudioContext | null = null;
// Per-user adaptive jitter buffer (discordJitterCore.mjs): scheduling
// each frame 20ms out chopped on any arrival jitter over 20ms.
const jitterSchedulers = new Map<string, JitterScheduler>();

// Per-user receive volume (io build35 NG: ユーザー毎音量調整不可).
// Each remote user plays through their own GainNode into the playback
// destination; the percent (0-200, Fluxer curve, callUiCore.mjs) is
// persisted per Discord user id in the studio profile so it survives
// reconnect and restart, like Discord/Fluxer participant volume.
const userGainNodes = new Map<string, GainNode>();
let userVolumes: Record<string, number> | null = null;
const userVolumeListeners = new Set<(volumes: Record<string, number>) => void>();

function loadUserVolumes(): Record<string, number> {
	if (!userVolumes) {
		userVolumes = sanitizeUserVolumes(
			(loadStudioProfile() as {discordUserVolumes?: unknown}).discordUserVolumes,
		);
	}
	return userVolumes;
}

export function getDiscordUserVolumes(): Record<string, number> {
	return loadUserVolumes();
}

export function getDiscordUserVolume(userId: string): number {
	return userVolumeOf(loadUserVolumes(), userId);
}

export function subscribeDiscordUserVolumes(
	listener: (volumes: Record<string, number>) => void,
): () => void {
	userVolumeListeners.add(listener);
	listener(loadUserVolumes());
	return () => userVolumeListeners.delete(listener);
}

export function setDiscordUserVolume(userId: string, percent: number): void {
	userVolumes = applyUserVolume(loadUserVolumes(), userId, percent);
	const saved = userVolumes;
	updateStudioProfile((profile) => {
		(profile as {discordUserVolumes?: Record<string, number>}).discordUserVolumes = saved;
	});
	const node = userGainNodes.get(userId);
	if (node && playbackCtx) {
		// Short ramp instead of a step: slider drags must not click.
		node.gain.setTargetAtTime(userVolumePercentToGain(getDiscordUserVolume(userId)), playbackCtx.currentTime, 0.02);
	}
	for (const listener of userVolumeListeners) listener(saved);
}

function userGainNode(ctx: AudioContext, userId: string): GainNode {
	let node = userGainNodes.get(userId);
	if (!node || node.context !== ctx) {
		node = ctx.createGain();
		node.gain.value = userVolumePercentToGain(getDiscordUserVolume(userId));
		node.connect(ctx.destination);
		userGainNodes.set(userId, node);
	}
	return node;
}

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
		else void startAudioEnds().catch(() => {});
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
	for (const node of userGainNodes.values()) { try { node.disconnect(); } catch {} }
	userGainNodes.clear();
	unsubscribePcm?.();
	unsubscribePcm = null;
	studioEngine.setExternalMasterConsumer(false);
	jitterSchedulers.clear();
}

function playReceived(userId: string, buffer: ArrayBuffer): void {
	if (current.phase !== 'connected' && current.phase !== 'joining') return;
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
	// Through the per-user gain (never straight to destination), so the
	// call panel slider is the actual receive level for this user.
	source.connect(userGainNode(ctx, userId));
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
	const key = `${args.guildId}:${args.channelId}`;
	if (current.phase === 'connected' && current.guildId === args.guildId && current.channelId === args.channelId) {
		return current;
	}
	if (joinInFlight?.key === key) return joinInFlight.promise;
	const generation = ++joinGeneration;
	emit({...current, phase: 'joining', guildId: args.guildId, channelId: args.channelId, error: null});
	const promise = (async (): Promise<DiscordVoiceState> => {
		try {
			await startAudioEnds();
			const state = await api.discordVoiceJoin({
				token: args.token,
				guildId: args.guildId,
				channelId: args.channelId,
				selfMute: current.selfMute,
				selfDeaf: current.selfDeaf,
			});
			if (generation === joinGeneration) {
				emit(state);
				recordDebugAction(
					`Discordボイス参加: phase=${state.phase} dave=${state.daveProtocolVersion} members=${state.members.length}`,
				);
			}
			return state;
		} catch (e) {
			// Superseded join (move/new click): its failure must not
			// stop the audio ends or stamp error over the new join.
			if (generation === joinGeneration) {
				stopAudioEnds();
				const message = e instanceof Error ? e.message : String(e);
				emit({...current, phase: 'error', error: message});
				recordDebugError('Discordボイス参加', e);
			}
			throw e;
		} finally {
			if (joinInFlight?.promise === promise) joinInFlight = null;
		}
	})();
	joinInFlight = {key, promise};
	return promise;
}

export async function connectDiscordVoiceGateway(token: string, guildId?: string): Promise<void> {
	wire();
	const api = getElectronAPI();
	if (api?.discordVoiceConnectGateway) emit(await api.discordVoiceConnectGateway({token, guildId}));
}

export async function leaveDiscordVoice(): Promise<void> {
	const api = getElectronAPI();
	joinGeneration++;
	joinInFlight = null;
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
	joinGeneration++;
	joinInFlight = null;
	stopAudioEnds();
	if (api?.discordVoiceDisconnect) emit(await api.discordVoiceDisconnect());
	else emit(idleState);
}
