// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Discord voice transport (bot gateway + voice gateway v8 + UDP RTP +
// DAVE E2EE), main process only. Root cause of the build32 NG
// "ボイスチャンネルをクリックしても参加できない": the renderer only
// switched to a call-shaped screen and showed 未接続; no join path
// existed at all. This module is that path, following the official
// voice-connections procedure (08資料 discord-reference-2026-12-22):
//   gateway opcode 4 -> wait BOTH VOICE_STATE_UPDATE (session_id) and
//   VOICE_SERVER_UPDATE (token/endpoint) -> voice WS ?v=8 Identify
//   (max_dave_protocol_version) -> Ready (ssrc/ip/port/modes) -> UDP
//   IP discovery -> Select Protocol (once) -> Session Description
//   (secret_key/mode/dave_protocol_version) -> Speaking -> Opus RTP.
// DAVE (MLS) runs inside the transport encryption via @snazzah/davey
// (MIT, NAPI-RS); Opus encode/decode via opusscript (WASM libopus,
// MIT/BSD-3) so no Electron-ABI native opus is needed. Since
// 2026-03-01 Discord voice is E2EE-only (close 4017 without DAVE),
// so frames are dropped, never sent plaintext, while DAVE cannot
// encrypt yet. The token is never stored or logged here.

import {createCipheriv, createDecipheriv, randomInt} from 'node:crypto';
import {createSocket} from 'node:dgram';
import {ipcMain, type WebContents} from 'electron';
import {normalizeDiscordToken} from './DiscordApiProxy';

const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
const INTENTS = (1 << 0) | (1 << 7); // GUILDS | GUILD_VOICE_STATES
const JOIN_TIMEOUT_MS = 15_000;
const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const SUPPORTED_MODES = ['aead_aes256_gcm_rtpsize'];

export interface DiscordVoiceMemberState {
	userId: string;
	guildId: string | null;
	channelId: string | null;
	selfVideo: boolean;
	selfStream: boolean;
	mute: boolean;
	deaf: boolean;
	selfMute: boolean;
	selfDeaf: boolean;
	suppress: boolean;
	speaking: boolean;
}

export interface DiscordVoiceState {
	phase: 'idle' | 'joining' | 'connected' | 'error';
	guildId: string | null;
	channelId: string | null;
	selfId: string | null;
	selfMute: boolean;
	selfDeaf: boolean;
	daveReady: boolean;
	daveProtocolVersion: number;
	members: Array<DiscordVoiceMemberState>;
	txFrames: number;
	rxFrames: number;
	droppedFrames: number;
	error: string | null;
}

interface DaveSessionLike {
	ready: boolean;
	canEncrypt: boolean;
	protocolVersion: number;
	getSerializedKeyPackage(): Buffer;
	setExternalSender(data: Buffer): void;
	processProposals(op: number, proposals: Buffer, recognized?: Array<string>): {commit: Buffer | null; welcome: Buffer | null};
	processWelcome(welcome: Buffer, recognized?: Array<string>): void;
	processCommit(commit: Buffer): boolean;
	prepareTransition(transitionId: number, protocolVersion: number): void;
	executeTransition(transitionId: number): boolean;
	encryptOpus(packet: Buffer): Buffer;
	decrypt(userId: string, mediaType: number, packet: Buffer): Buffer;
	setPassthroughMode(enabled: boolean, expirySeconds?: number): void;
	reinit(version: number, userId: string, channelId: string): void;
	reset(): void;
}

interface DaveyModule {
	DAVE_PROTOCOL_VERSION: number;
	DAVESession: new (version: number, userId: string, channelId: string) => DaveSessionLike;
}

interface OpusCodecLike {
	encode(pcm: Buffer, frameSize: number): Buffer;
	decode(packet: Buffer): Buffer;
	delete(): void;
}
type OpusScriptCtor = new (rate: number, channels: number, application: number) => OpusCodecLike;

let daveyModule: DaveyModule | null = null;
let opusCtor: OpusScriptCtor | null = null;
function loadDavey(): DaveyModule {
	if (!daveyModule) {
		// External native addon (asar-unpacked .node); require keeps it
		// out of the esbuild bundle, same as @fluxer/vst3-host.
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		daveyModule = require('@snazzah/davey') as DaveyModule;
	}
	return daveyModule;
}
function loadOpus(): OpusScriptCtor {
	if (!opusCtor) {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		opusCtor = require('opusscript') as OpusScriptCtor;
	}
	return opusCtor;
}

// ---- pure protocol helpers (unit-tested in DiscordVoice.test.ts) ----

export function buildIpDiscoveryPacket(ssrc: number): Buffer {
	const buf = Buffer.alloc(74);
	buf.writeUInt16BE(1, 0); // type: request
	buf.writeUInt16BE(70, 2); // length
	buf.writeUInt32BE(ssrc >>> 0, 4);
	return buf;
}

export function parseIpDiscoveryResponse(buf: Buffer): {address: string; port: number} | null {
	if (buf.length < 74) return null;
	const ipField = buf.subarray(8, 72);
	const nul = ipField.indexOf(0);
	const address = ipField.subarray(0, nul === -1 ? ipField.length : nul).toString('utf8');
	if (!address) return null;
	return {address, port: buf.readUInt16BE(72)};
}

export function buildRtpHeader(seq: number, timestamp: number, ssrc: number): Buffer {
	const header = Buffer.alloc(12);
	header[0] = 0x80;
	header[1] = 0x78; // payload type 120 (opus)
	header.writeUInt16BE(seq & 0xffff, 2);
	header.writeUInt32BE(timestamp >>> 0, 4);
	header.writeUInt32BE(ssrc >>> 0, 8);
	return header;
}

export interface ParsedRtp {
	seq: number;
	timestamp: number;
	ssrc: number;
	header: Buffer;
	payload: Buffer;
}

export function parseRtpPacket(buf: Buffer): ParsedRtp | null {
	if (buf.length < 12) return null;
	const version = buf[0] >> 6;
	if (version !== 2) return null;
	const padding = (buf[0] >> 5) & 1;
	const extension = (buf[0] >> 4) & 1;
	const csrcCount = buf[0] & 0x0f;
	let headerLen = 12 + csrcCount * 4;
	if (buf.length < headerLen) return null;
	if (extension) {
		if (buf.length < headerLen + 4) return null;
		const extWords = buf.readUInt16BE(headerLen + 2);
		headerLen += 4 + extWords * 4;
		if (buf.length < headerLen) return null;
	}
	let payloadEnd = buf.length;
	if (padding && payloadEnd > headerLen) {
		const pad = buf[buf.length - 1];
		if (pad > 0 && pad <= payloadEnd - headerLen) payloadEnd -= pad;
	}
	return {
		seq: buf.readUInt16BE(2),
		timestamp: buf.readUInt32BE(4),
		ssrc: buf.readUInt32BE(8),
		header: buf.subarray(0, headerLen),
		payload: buf.subarray(headerLen, payloadEnd),
	};
}

// aead_aes256_gcm_rtpsize: IV = 4-byte nonce counter + 8 zero bytes,
// AAD = RTP header, wire = header || ciphertext || tag(16) || nonce(4).
export function encryptTransport(header: Buffer, payload: Buffer, key: Buffer, nonceCounter: number): Buffer {
	const nonce = Buffer.alloc(4);
	nonce.writeUInt32BE(nonceCounter >>> 0, 0);
	const iv = Buffer.concat([nonce, Buffer.alloc(8)]);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	cipher.setAAD(header);
	const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
	return Buffer.concat([header, ciphertext, cipher.getAuthTag(), nonce]);
}

export function decryptTransport(header: Buffer, payload: Buffer, key: Buffer): Buffer | null {
	if (payload.length < 4 + 16) return null;
	const nonce = payload.subarray(payload.length - 4);
	const tag = payload.subarray(payload.length - 4 - 16, payload.length - 4);
	const ciphertext = payload.subarray(0, payload.length - 4 - 16);
	const iv = Buffer.concat([nonce, Buffer.alloc(8)]);
	try {
		const decipher = createDecipheriv('aes-256-gcm', key, iv);
		decipher.setAAD(header);
		decipher.setAuthTag(tag);
		return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
	} catch {
		return null;
	}
}

export function pickTransportMode(modes: Array<string>): string | null {
	for (const mode of SUPPORTED_MODES) {
		if (modes.includes(mode)) return mode;
	}
	return null;
}

// ---- RTP receive reorder / loss concealment (pure, unit-tested) ----
//
// UDP delivers voice packets out of order, duplicated and lost.
// Decoding in arrival order (the previous behaviour) feeds the Opus
// decoder a scrambled stream and turns every loss into a 20ms hole:
// constant choppiness even on a clean path. This buffer restores
// sequence order per sender, drops duplicates/late packets, holds a
// gap briefly for the missing packet to arrive, then declares it
// lost so the caller can conceal it (PLC) instead of leaving a hole.

export const RTP_REORDER_WAIT_MS = 60;
export const RTP_MAX_PENDING = 25; // 500ms of 20ms frames
export const RTP_MAX_PLC_FRAMES = 5; // conceal at most 100ms per gap

export type RtpReceiveAction<T> =
	| {type: 'packet'; seq: number; payload: T}
	| {type: 'plc'; seq: number};

export function rtpSeqDiff(seq: number, expected: number): number {
	// Signed distance in 16-bit sequence space (wrap-safe).
	return ((seq - expected + 0x8000) & 0xffff) - 0x8000;
}

export class RtpReorderBuffer<T> {
	private expected: number | null = null;
	private pending = new Map<number, T>();
	private gapSinceMs: number | null = null;
	droppedLateOrDuplicate = 0;
	declaredLost = 0;

	get hasGap(): boolean {
		return this.gapSinceMs !== null;
	}

	reset(): void {
		this.expected = null;
		this.pending.clear();
		this.gapSinceMs = null;
	}

	push(seq: number, payload: T, nowMs: number): Array<RtpReceiveAction<T>> {
		seq &= 0xffff;
		if (this.expected === null) {
			this.expected = (seq + 1) & 0xffff;
			return [{type: 'packet', seq, payload}];
		}
		const diff = rtpSeqDiff(seq, this.expected);
		if (diff < 0 || this.pending.has(seq)) {
			this.droppedLateOrDuplicate++;
			return [];
		}
		if (diff > RTP_MAX_PENDING) {
			// Sender restart or a loss burst far beyond concealment:
			// jump the timeline instead of PLC-ing seconds of audio.
			// The renderer rebuffers on the resulting wall-clock gap.
			this.pending.clear();
			this.gapSinceMs = null;
			this.expected = (seq + 1) & 0xffff;
			return [{type: 'packet', seq, payload}];
		}
		if (diff > 0) {
			this.pending.set(seq, payload);
			if (this.gapSinceMs === null) this.gapSinceMs = nowMs;
			return [];
		}
		const actions: Array<RtpReceiveAction<T>> = [{type: 'packet', seq, payload}];
		this.expected = (seq + 1) & 0xffff;
		this.drain(actions);
		return actions;
	}

	// Called by the caller's timer once the reorder wait expires:
	// declare missing sequence numbers lost (PLC), up to the cap,
	// then release everything that is now consecutive.
	flushExpired(nowMs: number): Array<RtpReceiveAction<T>> {
		if (this.expected === null || this.gapSinceMs === null) return [];
		if (nowMs - this.gapSinceMs < RTP_REORDER_WAIT_MS) return [];
		const actions: Array<RtpReceiveAction<T>> = [];
		let plc = 0;
		while (this.pending.size > 0 && !this.pending.has(this.expected)) {
			if (plc >= RTP_MAX_PLC_FRAMES) {
				// Gap longer than concealment: jump to the oldest
				// pending packet rather than fabricating more audio.
				let oldest: number | null = null;
				let oldestDiff = Infinity;
				for (const seq of this.pending.keys()) {
					const d = rtpSeqDiff(seq, this.expected);
					if (d >= 0 && d < oldestDiff) { oldestDiff = d; oldest = seq; }
				}
				if (oldest === null) break;
				this.expected = oldest;
				break;
			}
			actions.push({type: 'plc', seq: this.expected});
			this.declaredLost++;
			plc++;
			this.expected = (this.expected + 1) & 0xffff;
		}
		this.drain(actions);
		// A further gap behind the drained run starts a fresh wait.
		this.gapSinceMs = this.pending.size > 0 ? nowMs : null;
		return actions;
	}

	private drain(actions: Array<RtpReceiveAction<T>>): void {
		while (this.expected !== null && this.pending.has(this.expected)) {
			const seq = this.expected;
			actions.push({type: 'packet', seq, payload: this.pending.get(seq) as T});
			this.pending.delete(seq);
			this.expected = (seq + 1) & 0xffff;
		}
		if (this.pending.size === 0) this.gapSinceMs = null;
	}
}

// PLC frame: repeat the last decoded PCM with a fade, so a lost
// 20ms frame is a soft continuation instead of a hard hole/click.
// (opusscript exposes no opus_decode(NULL) PLC entry point, and
// guessing at its null handling on device is not safe.)
export function buildPlcPcm(lastPcm: Buffer | null, consecutivePlc: number): Buffer {
	const frameBytes = 960 * 2 * 2; // 20ms stereo Int16LE @48kHz
	if (!lastPcm || lastPcm.length !== frameBytes) return Buffer.alloc(frameBytes);
	const gain = Math.pow(0.7, consecutivePlc + 1);
	const out = Buffer.alloc(frameBytes);
	for (let i = 0; i < frameBytes; i += 2) {
		out.writeInt16LE(Math.round(lastPcm.readInt16LE(i) * gain), i);
	}
	return out;
}

// ---- session ----

type Json = Record<string, unknown>;

export interface DiscordUdpSocketLike {
	on(event: 'message', listener: (msg: Buffer) => void): void;
	on(event: 'error', listener: (error: Error) => void): void;
	send(buffer: Buffer, port: number, address: string, callback?: (error: Error | null) => void): void;
	close(): void;
}

export interface DiscordVoiceSessionOptions {
	// Test seams for the mock-server proof; production uses Discord.
	gatewayUrl?: string;
	voiceUrlForEndpoint?: (endpoint: string) => string;
	createUdpSocket?: () => DiscordUdpSocketLike;
}

export class DiscordVoiceSession {
	private readonly gatewayUrl: string;
	private readonly voiceUrlForEndpoint: (endpoint: string) => string;
	private readonly createUdpSocket: () => DiscordUdpSocketLike;

	constructor(options: DiscordVoiceSessionOptions = {}) {
		this.gatewayUrl = options.gatewayUrl ?? GATEWAY_URL;
		this.voiceUrlForEndpoint = options.voiceUrlForEndpoint ?? ((endpoint) => `wss://${endpoint}/?v=8`);
		this.createUdpSocket =
			options.createUdpSocket ?? (() => createSocket('udp4') as unknown as DiscordUdpSocketLike);
	}

	private sender: Pick<WebContents, 'send' | 'isDestroyed'> | null = null;
	private token = '';
	private gateway: WebSocket | null = null;
	private gatewaySeq: number | null = null;
	private gatewayHeartbeat: ReturnType<typeof setInterval> | null = null;
	private gatewayReady = false;
	private gatewayPromise: Promise<void> | null = null;
	// Monotonic voice-attempt generation (build35: connected/error
	// alternation + move-dead). Every join/move/leave/server-restart
	// bumps it; async completions, timers and stale sockets captured
	// under an older generation must never touch current state.
	private voiceGeneration = 0;
	private joinPromise: Promise<DiscordVoiceState> | null = null;
	private joinTargetKey: string | null = null;
	private selfVoiceSessionId: string | null = null;
	private activeServerKey: string | null = null;
	private selectProtocolSent = false;
	private readyHandled = false;
	private moveRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
	private selfId: string | null = null;
	private gatewaySessionId: string | null = null;

	private phase: DiscordVoiceState['phase'] = 'idle';
	private guildId: string | null = null;
	private channelId: string | null = null;
	private selfMute = false;
	private selfDeaf = false;
	private error: string | null = null;

	// Join handshake: BOTH events are required before voice WS.
	private pendingSessionId: string | null = null;
	private pendingServer: {token: string; endpoint: string} | null = null;
	private joinTimer: ReturnType<typeof setTimeout> | null = null;
	private joinResolve: (() => void) | null = null;
	private joinReject: ((e: Error) => void) | null = null;

	private voiceWs: WebSocket | null = null;
	private voiceHeartbeat: ReturnType<typeof setInterval> | null = null;
	private voiceSeqAck: number | null = null;
	private ssrc = 0;
	private udp: DiscordUdpSocketLike | null = null;
	private udpRemote: {address: string; port: number} | null = null;
	private secretKey: Buffer | null = null;
	private mode: string | null = null;
	private dave: DaveSessionLike | null = null;
	private daveProtocolVersion = 0;
	private recognizedUserIds = new Set<string>();
	private pendingTransitions = new Set<number>();

	private encoder: OpusCodecLike | null = null;
	private decoders = new Map<string, OpusCodecLike>();
	private receiveBuffers = new Map<string, RtpReorderBuffer<Buffer>>();
	private receiveTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private receiveSsrc = new Map<string, number>();
	private lastRxPcm = new Map<string, Buffer>();
	private consecutivePlc = new Map<string, number>();
	private ssrcToUser = new Map<number, string>();
	private voiceStates = new Map<string, DiscordVoiceMemberState>();
	private speakingUsers = new Set<string>();

	private rtpSeq = randomInt(0, 0xffff);
	private rtpTimestamp = randomInt(0, 0xffffffff);
	private nonceCounter = 0;
	private speaking = false;
	private lastTxAt = 0;
	private speakingTimer: ReturnType<typeof setTimeout> | null = null;
	private udpKeepalive: ReturnType<typeof setInterval> | null = null;
	private txFrames = 0;
	private rxFrames = 0;
	private droppedFrames = 0;
	private statePushTimer: ReturnType<typeof setTimeout> | null = null;

	state(): DiscordVoiceState {
		// All channels: renderer shows occupants under each voice
		// channel (build34: only own channel was published).
		const members = [...this.voiceStates.values()]
			.filter((m) => m.channelId !== null)
			.map((m) => ({...m, speaking: this.speakingUsers.has(m.userId)}));
		return {
			phase: this.phase,
			guildId: this.guildId,
			channelId: this.channelId,
			selfId: this.selfId,
			selfMute: this.selfMute,
			selfDeaf: this.selfDeaf,
			daveReady: this.dave?.ready ?? false,
			daveProtocolVersion: this.daveProtocolVersion,
			members,
			txFrames: this.txFrames,
			rxFrames: this.rxFrames,
			droppedFrames: this.droppedFrames,
			error: this.error,
		};
	}

	private pushState(): void {
		if (this.statePushTimer) return;
		this.statePushTimer = setTimeout(() => {
			this.statePushTimer = null;
			if (this.sender && !this.sender.isDestroyed()) {
				this.sender.send('discord-voice-state', this.state());
			}
		}, 50);
	}

	async join(
		sender: Pick<WebContents, 'send' | 'isDestroyed'>,
		args: {token: string; guildId: string; channelId: string; selfMute?: boolean; selfDeaf?: boolean},
	): Promise<DiscordVoiceState> {
		this.sender = sender;
		const token = normalizeDiscordToken(args.token);
		if (!token) throw new Error('ボットトークンが未入力です');
		if (!args.guildId || !args.channelId) throw new Error('サーバー/チャンネルが指定されていません');
		const targetKey = `${args.guildId}:${args.channelId}`;
		// Idempotent re-join: clicking the joined channel (or a state
		// push racing the click) must not tear down a live transport.
		if (this.phase === 'connected' && this.joinTargetKey === targetKey && token === this.token) {
			return this.state();
		}
		// Single-flight: concurrent joins to the same target share one
		// handshake instead of overwriting joinResolve and orphaning
		// the first caller (which then reported a spurious error).
		if (this.phase === 'joining' && this.joinPromise && this.joinTargetKey === targetKey && token === this.token) {
			return this.joinPromise;
		}
		// Token change invalidates the old gateway session entirely.
		if (this.gateway && token !== this.token) this.teardownGateway();
		const generation = ++this.voiceGeneration;
		this.joinTargetKey = targetKey;
		this.token = token;
		this.guildId = args.guildId;
		this.channelId = args.channelId;
		this.selfMute = args.selfMute ?? this.selfMute;
		this.selfDeaf = args.selfDeaf ?? this.selfDeaf;
		this.error = null;
		this.phase = 'joining';
		this.pushState();
		const promise = (async (): Promise<DiscordVoiceState> => {
			try {
				await this.ensureGateway();
				if (generation !== this.voiceGeneration) throw new Error('ボイス参加が新しい参加要求に置き換えられました');
				await this.requestVoiceJoin(generation);
				return this.state();
			} catch (e) {
				// A superseded attempt must not stamp error over the
				// newer attempt that replaced it.
				if (generation === this.voiceGeneration) {
					this.phase = 'error';
					this.error = e instanceof Error ? e.message : String(e);
					this.pushState();
				}
				throw e;
			} finally {
				if (this.joinPromise === promise) {
					this.joinPromise = null;
				}
			}
		})();
		this.joinPromise = promise;
		return promise;
	}

	async connectGateway(sender: Pick<WebContents, 'send' | 'isDestroyed'>, args: {token: string; guildId?: string}): Promise<DiscordVoiceState> {
		this.sender = sender;
		const token = normalizeDiscordToken(args.token);
		if (!token) throw new Error('ボットトークンが未入力です');
		if (this.gateway && token !== this.token) this.teardownGateway();
		this.token = token;
		if (args.guildId && this.phase !== 'connected' && this.phase !== 'joining') this.guildId = args.guildId;
		await this.ensureGateway();
		this.pushState();
		return this.state();
	}

	async leave(): Promise<DiscordVoiceState> {
		this.voiceGeneration++;
		this.joinTargetKey = null;
		this.failJoin(new Error('ボイスチャンネルから退出しました'));
		this.sendGateway(4, {guild_id: this.guildId, channel_id: null, self_mute: false, self_deaf: false});
		this.teardownVoice();
		this.phase = 'idle';
		this.channelId = null;
		this.error = null;
		this.pushState();
		return this.state();
	}

	async setSelfMuteDeaf(args: {selfMute?: boolean; selfDeaf?: boolean}): Promise<DiscordVoiceState> {
		if (args.selfMute !== undefined) this.selfMute = args.selfMute;
		if (args.selfDeaf !== undefined) this.selfDeaf = args.selfDeaf;
		if (this.guildId && this.channelId) {
			this.sendGateway(4, {
				guild_id: this.guildId,
				channel_id: this.channelId,
				self_mute: this.selfMute,
				self_deaf: this.selfDeaf,
			});
		}
		this.pushState();
		return this.state();
	}

	disconnect(): DiscordVoiceState {
		this.voiceGeneration++;
		this.joinTargetKey = null;
		this.failJoin(new Error('Discordボイスを切断しました'));
		this.teardownVoice();
		this.teardownGateway();
		this.phase = 'idle';
		this.guildId = null;
		this.channelId = null;
		this.token = '';
		this.pushState();
		return this.state();
	}

	// ---- bot gateway ----

	private ensureGateway(): Promise<void> {
		if (this.gateway && this.gatewayReady) return Promise.resolve();
		// Single-flight: a second caller while connecting must share
		// this socket. Creating another gateway session split the
		// voice session_id across sessions and invalidated joins.
		if (this.gatewayPromise) return this.gatewayPromise;
		const promise = new Promise<void>((resolve, reject) => {
			const ws = new WebSocket(this.gatewayUrl);
			this.gateway = ws;
			let settled = false;
			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					reject(new Error('Discordゲートウェイ接続がタイムアウトしました'));
				}
			}, JOIN_TIMEOUT_MS);
			ws.addEventListener('message', (event) => {
				if (this.gateway !== ws) return; // stale gateway session
				let payload: Json;
				try {
					payload = JSON.parse(String(event.data)) as Json;
				} catch {
					return;
				}
				if (typeof payload.s === 'number') this.gatewaySeq = payload.s;
				const op = payload.op as number;
				const d = (payload.d ?? {}) as Json;
				if (op === 10) {
					const interval = Number(d.heartbeat_interval) || 41250;
					if (this.gatewayHeartbeat) clearInterval(this.gatewayHeartbeat);
					this.gatewayHeartbeat = setInterval(() => {
						if (this.gateway === ws) this.sendGateway(1, this.gatewaySeq);
					}, interval);
					this.sendGateway(2, {
						token: this.token,
						intents: INTENTS,
						properties: {os: process.platform, browser: 'fluxer_i', device: 'fluxer_i'},
					});
				} else if (op === 0) {
					const t = payload.t as string;
					if (t === 'READY') {
						this.gatewayReady = true;
						this.gatewaySessionId = String(d.session_id ?? '');
						const user = d.user as Json | undefined;
						this.selfId = user ? String(user.id) : null;
						if (!settled) {
							settled = true;
							clearTimeout(timer);
							resolve();
						}
					} else if (t === 'GUILD_CREATE') {
						const gid = String(d.id ?? '');
						const states = Array.isArray(d.voice_states) ? (d.voice_states as Array<Json>) : [];
						for (const vs of states) this.onGatewayVoiceState({...vs, guild_id: gid});
						this.pushState();
					} else if (t === 'VOICE_STATE_UPDATE') {
						this.onGatewayVoiceState(d);
					} else if (t === 'VOICE_SERVER_UPDATE') {
						this.onVoiceServerUpdate(d);
					}
				} else if (op === 7) {
					// Reconnect requested: drop and let the next join rebuild.
					ws.close();
				} else if (op === 9) {
					this.gatewayReady = false;
				}
			});
			ws.addEventListener('close', (event) => {
				if (this.gateway === ws) {
					this.gateway = null;
					this.gatewayReady = false;
					if (this.gatewayHeartbeat) clearInterval(this.gatewayHeartbeat);
					this.gatewayHeartbeat = null;
				}
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					reject(
						new Error(
							event.code === 4004
								? 'Discordトークンが無効です（ゲートウェイ認証失敗）'
								: `Discordゲートウェイが切断されました (code ${event.code})`,
						),
					);
				} else if (this.phase === 'connected' || this.phase === 'joining') {
					this.voiceGeneration++;
					this.phase = 'error';
					this.error = `Discordゲートウェイが切断されました (code ${event.code})`;
					this.teardownVoice();
					this.pushState();
				}
			});
			ws.addEventListener('error', () => {
				if (this.gateway !== ws) return;
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					reject(new Error('Discordゲートウェイへ接続できません'));
				}
			});
		});
		this.gatewayPromise = promise;
		const clear = () => {
			if (this.gatewayPromise === promise) this.gatewayPromise = null;
		};
		promise.then(clear, clear);
		return promise;
	}

	private sendGateway(op: number, d: unknown): void {
		if (this.gateway && this.gateway.readyState === WebSocket.OPEN) {
			this.gateway.send(JSON.stringify({op, d}));
		}
	}

	private onGatewayVoiceState(d: Json): void {
		const userId = String(d.user_id ?? '');
		if (!userId) return;
		const channelId = (d.channel_id as string | null) ?? null;
		this.voiceStates.set(userId, {
			userId,
			guildId: typeof d.guild_id === 'string' ? d.guild_id : this.guildId,
			channelId,
			selfVideo: d.self_video === true,
			selfStream: d.self_stream === true,
			mute: d.mute === true,
			deaf: d.deaf === true,
			selfMute: d.self_mute === true,
			selfDeaf: d.self_deaf === true,
			suppress: d.suppress === true,
			speaking: this.speakingUsers.has(userId),
		});
		if (userId === this.selfId) {
			if (typeof d.session_id === 'string' && d.session_id) this.selfVoiceSessionId = d.session_id;
			if (channelId === null && (this.phase === 'connected' || this.phase === 'joining')) {
				// Moved out / disconnected by a moderator.
				this.voiceGeneration++;
				this.joinTargetKey = null;
				this.failJoin(new Error('ボイスチャンネルから切断されました'));
				this.teardownVoice();
				this.phase = 'idle';
				this.channelId = null;
				this.error = 'ボイスチャンネルから切断されました';
			} else if (
				channelId &&
				channelId !== this.channelId &&
				(this.phase === 'connected' || this.phase === 'joining')
			) {
				// Move (moderator or own click racing the gateway echo):
				// adopt the channel and rebuild TX/RX from scratch. A
				// VOICE_SERVER_UPDATE that arrived first is kept in
				// pendingServer and consumed now with the NEW channel
				// (consuming it earlier reinit'd DAVE for the old
				// channel and the later move event killed the fresh
				// transport, leaving TX dead until manual rejoin).
				const generation = ++this.voiceGeneration;
				this.channelId = channelId;
				this.joinTargetKey = this.guildId ? `${this.guildId}:${channelId}` : null;
				this.phase = 'joining';
				this.error = null;
				this.pendingSessionId = this.selfVoiceSessionId;
				this.teardownVoiceTransport();
				this.maybeStartVoiceWs();
				this.armMoveRecovery(generation, channelId);
			} else if (this.phase === 'joining' && typeof d.session_id === 'string' && d.session_id) {
				// Only a joining attempt consumes the session half; a
				// connected session must not re-arm maybeStartVoiceWs
				// (that is what let duplicate server updates restart
				// a healthy transport and alternate connected/error).
				this.pendingSessionId = d.session_id;
				this.maybeStartVoiceWs();
			}
		}
		this.pushState();
	}

	// If a move's server half never arrives (same voice server), the
	// manual rejoin that fixed it on device, automated exactly once
	// for this generation. A handshake already in flight is left
	// alone instead of being torn down by the recovery itself.
	private armMoveRecovery(generation: number, channelId: string): void {
		if (this.moveRecoveryTimer) clearTimeout(this.moveRecoveryTimer);
		this.moveRecoveryTimer = setTimeout(() => {
			this.moveRecoveryTimer = null;
			if (generation !== this.voiceGeneration) return;
			if (this.phase !== 'joining' || this.channelId !== channelId) return;
			if (this.voiceWs) return; // handshake in flight; join timer bounds it
			void this.requestVoiceJoin(generation).catch((e: unknown) => {
				if (generation !== this.voiceGeneration) return;
				this.phase = 'error';
				this.error = e instanceof Error ? e.message : String(e);
				this.pushState();
			});
		}, 6000);
	}

	private onVoiceServerUpdate(d: Json): void {
		if (String(d.guild_id ?? '') !== this.guildId) return;
		const endpoint = typeof d.endpoint === 'string' ? d.endpoint : null;
		if (!endpoint) return; // endpoint null = server migrating; wait for the next update
		const server = {token: String(d.token ?? ''), endpoint};
		const serverKey = `${endpoint}:${server.token}`;
		// Duplicate update for the transport already running/starting:
		// ignore. Restarting on it tore down a healthy connection,
		// whose replacement then errored, alternating connected and
		// 接続できません (build35, 4 connects / 4 errors).
		if (serverKey === this.activeServerKey && this.phase !== 'error' && this.phase !== 'idle') return;
		if (this.phase === 'connected') {
			// Genuine server migration/move with a fresh token while
			// connected: rebuild once, reusing our voice session_id.
			const generation = ++this.voiceGeneration;
			this.phase = 'joining';
			this.error = null;
			this.pendingSessionId = this.selfVoiceSessionId;
			this.pendingServer = server;
			this.teardownVoiceTransport();
			this.maybeStartVoiceWs();
			if (this.channelId) this.armMoveRecovery(generation, this.channelId);
			this.pushState();
			return;
		}
		if (this.phase !== 'joining') return;
		this.pendingServer = server;
		this.maybeStartVoiceWs();
	}

	private requestVoiceJoin(generation: number): Promise<void> {
		return new Promise((resolve, reject) => {
			// Supersede any previous waiter instead of orphaning it.
			this.failJoin(new Error('ボイス参加が新しい参加要求に置き換えられました'));
			this.joinResolve = resolve;
			this.joinReject = reject;
			this.pendingSessionId = null;
			this.pendingServer = null;
			if (this.joinTimer) clearTimeout(this.joinTimer);
			this.joinTimer = setTimeout(() => {
				if (generation !== this.voiceGeneration) return;
				this.failJoin(
					new Error(
						'ボイス参加がタイムアウトしました（チャンネル満員、接続権限不足、またはサーバー移行中の可能性があります）',
					),
				);
			}, JOIN_TIMEOUT_MS);
			this.teardownVoiceTransport();
			this.sendGateway(4, {
				guild_id: this.guildId,
				channel_id: this.channelId,
				self_mute: this.selfMute,
				self_deaf: this.selfDeaf,
			});
		});
	}

	private failJoin(e: Error): void {
		if (this.joinTimer) clearTimeout(this.joinTimer);
		this.joinTimer = null;
		const reject = this.joinReject;
		this.joinResolve = null;
		this.joinReject = null;
		reject?.(e);
	}

	private succeedJoin(): void {
		if (this.joinTimer) clearTimeout(this.joinTimer);
		this.joinTimer = null;
		const resolve = this.joinResolve;
		this.joinResolve = null;
		this.joinReject = null;
		resolve?.();
	}

	private maybeStartVoiceWs(): void {
		// Both halves are mandatory; one alone must never advance.
		if (!this.pendingSessionId || !this.pendingServer || !this.guildId || !this.channelId || !this.selfId) return;
		const {token, endpoint} = this.pendingServer;
		const sessionId = this.pendingSessionId;
		// Consume BOTH halves. Leaving pendingSessionId armed let any
		// later VOICE_SERVER_UPDATE restart a connected transport.
		this.pendingServer = null;
		this.pendingSessionId = null;
		this.activeServerKey = `${endpoint}:${token}`;
		this.startVoiceWs(endpoint, token, sessionId);
	}

	// ---- voice gateway ----

	private startVoiceWs(endpoint: string, token: string, sessionId: string): void {
		this.teardownVoiceTransport();
		this.selectProtocolSent = false;
		this.readyHandled = false;
		const davey = loadDavey();
		const ws = new WebSocket(this.voiceUrlForEndpoint(endpoint));
		this.voiceWs = ws;
		ws.binaryType = 'arraybuffer';
		ws.addEventListener('message', (event) => {
			if (this.voiceWs !== ws) return; // stale voice socket
			if (typeof event.data === 'string') {
				let payload: Json;
				try {
					payload = JSON.parse(event.data) as Json;
				} catch {
					return;
				}
				this.onVoiceJson(payload, token, sessionId, davey);
			} else {
				const buf = Buffer.from(event.data as ArrayBuffer);
				this.onVoiceBinary(buf);
			}
		});
		ws.addEventListener('close', (event) => {
			if (this.voiceWs !== ws) return;
			this.voiceWs = null;
			if (this.voiceHeartbeat) clearInterval(this.voiceHeartbeat);
			this.voiceHeartbeat = null;
			if (this.phase === 'joining') {
				this.failJoin(new Error(this.voiceCloseReason(event.code)));
				this.phase = 'error';
				this.error = this.voiceCloseReason(event.code);
			} else if (this.phase === 'connected') {
				// 4014 = disconnected/moved: gateway events drive the
				// rejoin; anything else is a real drop.
				if (event.code !== 4014) {
					this.voiceGeneration++;
					this.phase = 'error';
					this.error = this.voiceCloseReason(event.code);
					this.teardownVoiceTransport();
				}
			}
			this.pushState();
		});
		ws.addEventListener('error', () => {
			if (this.voiceWs !== ws) return; // stale socket must not fail the current join
			if (this.phase === 'joining') {
				this.failJoin(new Error('Discordボイスサーバーへ接続できません'));
				this.phase = 'error';
				this.error = 'Discordボイスサーバーへ接続できません';
				this.pushState();
			}
		});
	}

	private voiceCloseReason(code: number): string {
		switch (code) {
			case 4006:
				return 'ボイスセッションが無効です（再参加してください）';
			case 4011:
				return 'ボイスサーバーが見つかりません';
			case 4012:
				return 'ボイスプロトコルが不明です';
			case 4014:
				return 'ボイスチャンネルから切断されました';
			case 4017:
				return 'DAVE E2EEが必須です（このビルドのDAVE初期化に失敗しています）';
			default:
				return `Discordボイス接続が切断されました (code ${code})`;
		}
	}

	private sendVoiceJson(op: number, d: unknown): void {
		if (this.voiceWs && this.voiceWs.readyState === WebSocket.OPEN) {
			this.voiceWs.send(JSON.stringify({op, d}));
		}
	}

	private sendVoiceBinary(op: number, payload: Buffer): void {
		if (this.voiceWs && this.voiceWs.readyState === WebSocket.OPEN) {
			this.voiceWs.send(Buffer.concat([Buffer.from([op]), payload]));
		}
	}

	private onVoiceJson(payload: Json, token: string, sessionId: string, davey: DaveyModule): void {
		const op = payload.op as number;
		const d = (payload.d ?? {}) as Json;
		if (typeof payload.seq === 'number') this.voiceSeqAck = payload.seq;
		switch (op) {
			case 8: {
				// Hello
				const interval = Number(d.heartbeat_interval) || 13750;
				if (this.voiceHeartbeat) clearInterval(this.voiceHeartbeat);
				this.voiceHeartbeat = setInterval(() => {
					this.sendVoiceJson(3, {t: Date.now(), seq_ack: this.voiceSeqAck});
				}, interval);
				this.sendVoiceJson(0, {
					server_id: this.guildId,
					user_id: this.selfId,
					session_id: sessionId,
					token,
					max_dave_protocol_version: davey.DAVE_PROTOCOL_VERSION,
				});
				break;
			}
			case 2: {
				// Ready (once per socket; a duplicate overwrote the UDP
				// socket and leaked the previous one still receiving)
				if (this.readyHandled) break;
				this.readyHandled = true;
				this.ssrc = Number(d.ssrc) >>> 0;
				const modes = Array.isArray(d.modes) ? (d.modes as Array<string>) : [];
				this.mode = pickTransportMode(modes);
				if (!this.mode) {
					this.failJoin(new Error(`対応するボイス暗号化モードがありません (${modes.join(', ')})`));
					this.phase = 'error';
					this.error = '対応するボイス暗号化モードがありません';
					this.pushState();
					return;
				}
				this.openUdp(String(d.ip), Number(d.port));
				break;
			}
			case 4: {
				// Session Description (once per join attempt)
				if (this.phase !== 'joining') break;
				this.mode = String(d.mode ?? this.mode);
				const key = d.secret_key as Array<number> | undefined;
				this.secretKey = key ? Buffer.from(key) : null;
				this.daveProtocolVersion = Number(d.dave_protocol_version ?? 0);
				if (this.daveProtocolVersion > 0 && this.selfId && this.channelId) {
					if (this.dave) this.dave.reinit(this.daveProtocolVersion, this.selfId, this.channelId);
					else this.dave = new davey.DAVESession(this.daveProtocolVersion, this.selfId, this.channelId);
					this.dave.setPassthroughMode(false);
					this.sendVoiceBinary(26, this.dave.getSerializedKeyPackage());
				} else if (this.dave) {
					this.dave.reset();
					this.dave.setPassthroughMode(true);
				}
				// Fresh SSRC/session: reset TX sequence, nonce and the
				// Opus encoder so a move never continues the old
				// channel's stream state into the new one.
				this.rtpSeq = randomInt(0, 0xffff);
				this.rtpTimestamp = randomInt(0, 0xffffffff);
				this.nonceCounter = 0;
				this.speaking = false;
				if (this.encoder) {
					this.encoder.delete();
					this.encoder = null;
				}
				this.phase = 'connected';
				this.error = null;
				this.succeedJoin();
				this.pushState();
				break;
			}
			case 5: {
				// Speaking
				const userId = String(d.user_id ?? '');
				const ssrc = Number(d.ssrc) >>> 0;
				if (userId && ssrc) this.ssrcToUser.set(ssrc, userId);
				if (userId) {
					if (Number(d.speaking ?? 0) > 0) this.speakingUsers.add(userId);
					else this.speakingUsers.delete(userId);
				}
				this.pushState();
				break;
			}
			case 11: {
				// Clients Connect
				const ids = Array.isArray(d.user_ids) ? (d.user_ids as Array<string>) : [];
				for (const id of ids) this.recognizedUserIds.add(String(id));
				break;
			}
			case 13: {
				// Client Disconnect
				const userId = String(d.user_id ?? '');
				this.recognizedUserIds.delete(userId);
				this.speakingUsers.delete(userId);
				this.resetReceiveUser(userId);
				for (const [ssrc, uid] of this.ssrcToUser) {
					if (uid === userId) this.ssrcToUser.delete(ssrc);
				}
				this.pushState();
				break;
			}
			case 21: {
				// DAVE Prepare Transition
				const transitionId = Number(d.transition_id);
				const version = Number(d.protocol_version);
				if (version === 0) this.dave?.setPassthroughMode(true);
				if (transitionId === 0) {
					this.dave?.executeTransition(0);
				} else {
					this.dave?.prepareTransition(transitionId, version);
					this.pendingTransitions.add(transitionId);
					this.sendVoiceJson(23, {transition_id: transitionId});
				}
				this.pushState();
				break;
			}
			case 22: {
				// DAVE Execute Transition
				const transitionId = Number(d.transition_id);
				this.dave?.executeTransition(transitionId);
				this.pendingTransitions.delete(transitionId);
				this.pushState();
				break;
			}
			case 24: {
				// DAVE Prepare Epoch
				const epoch = Number(d.epoch);
				const version = Number(d.protocol_version);
				if (epoch === 1 && this.selfId && this.channelId) {
					if (this.dave) this.dave.reinit(version, this.selfId, this.channelId);
					else this.dave = new davey.DAVESession(version, this.selfId, this.channelId);
					this.daveProtocolVersion = version;
					this.sendVoiceBinary(26, this.dave.getSerializedKeyPackage());
				}
				break;
			}
			default:
				break;
		}
	}

	private onVoiceBinary(buf: Buffer): void {
		if (buf.length < 3) return;
		// Server->client binary: 2-byte BE sequence + 1-byte opcode.
		const op = buf[2];
		const payload = buf.subarray(3);
		if (!this.dave) return;
		const recognized = [...this.recognizedUserIds, ...(this.selfId ? [this.selfId] : [])];
		try {
			switch (op) {
				case 25: // MLS External Sender
					this.dave.setExternalSender(Buffer.from(payload));
					break;
				case 27: {
					// MLS Proposals: first byte is operation type.
					const optype = payload[0];
					const result = this.dave.processProposals(optype, Buffer.from(payload.subarray(1)), recognized);
					if (result.commit) {
						this.sendVoiceBinary(
							28,
							result.welcome ? Buffer.concat([result.commit, result.welcome]) : result.commit,
						);
					}
					break;
				}
				case 29: {
					// MLS Announce Commit Transition
					const transitionId = payload.readUInt16BE(0);
					if (this.dave.processCommit(Buffer.from(payload.subarray(2)))) {
						this.dave.prepareTransition(transitionId, this.dave.protocolVersion);
						if (transitionId !== 0) {
							this.pendingTransitions.add(transitionId);
							this.sendVoiceJson(23, {transition_id: transitionId});
						}
					}
					break;
				}
				case 30: {
					// MLS Welcome
					const transitionId = payload.readUInt16BE(0);
					this.dave.processWelcome(Buffer.from(payload.subarray(2)), recognized);
					this.dave.prepareTransition(transitionId, this.dave.protocolVersion);
					if (transitionId !== 0) {
						this.pendingTransitions.add(transitionId);
						this.sendVoiceJson(23, {transition_id: transitionId});
					}
					break;
				}
				default:
					break;
			}
		} catch (e) {
			if ((op === 29 || op === 30) && payload.length >= 2 && this.selfId && this.channelId) {
				const transitionId = payload.readUInt16BE(0);
				this.sendVoiceJson(31, {transition_id: transitionId});
				this.dave.reinit(this.daveProtocolVersion, this.selfId, this.channelId);
				this.sendVoiceBinary(26, this.dave.getSerializedKeyPackage());
			}
			this.error = `DAVE鍵交換エラー: ${e instanceof Error ? e.message : String(e)}`;
		}
		this.pushState();
	}

	// ---- UDP / RTP ----

	private openUdp(ip: string, port: number): void {
		if (this.udp) {
			try {
				this.udp.close();
			} catch {
				/* already closed */
			}
			this.udp = null;
		}
		this.udpRemote = {address: ip, port};
		const socket = this.createUdpSocket();
		this.udp = socket;
		socket.on('message', (msg) => {
			if (this.udp !== socket) return; // stale UDP socket (pre-move)
			this.onUdpMessage(msg);
		});
		socket.on('error', () => {
			if (this.udp !== socket) return;
			if (this.phase === 'joining') this.failJoin(new Error('DiscordボイスUDPでエラーが発生しました'));
		});
		socket.send(buildIpDiscoveryPacket(this.ssrc), port, ip, (error) => {
			if (this.udp !== socket) return;
			if (error && this.phase === 'joining') {
				this.failJoin(new Error(`DiscordボイスUDP送信に失敗しました: ${error.message}`));
				this.phase = 'error';
				this.error = `DiscordボイスUDP送信に失敗しました: ${error.message}`;
				this.pushState();
			}
		});
	}

	private onUdpMessage(msg: Buffer): void {
		if (!this.secretKey) {
			// IP discovery response (before Session Description).
			const discovered = parseIpDiscoveryResponse(msg);
			if (!discovered || !this.mode) return;
			if (this.selectProtocolSent) return; // Select Protocol exactly once
			this.selectProtocolSent = true;
			this.sendVoiceJson(1, {
				protocol: 'udp',
				data: {address: discovered.address, port: discovered.port, mode: this.mode},
			});
			if (this.udpKeepalive) clearInterval(this.udpKeepalive);
			let counter = 0;
			const keepaliveSocket = this.udp;
			const keepaliveRemote = this.udpRemote;
			this.udpKeepalive = setInterval(() => {
				if (!keepaliveSocket || this.udp !== keepaliveSocket || !keepaliveRemote) return;
				const keepalive = Buffer.alloc(8);
				keepalive.writeUInt32LE(counter++ >>> 0, 0);
				keepaliveSocket.send(keepalive, keepaliveRemote.port, keepaliveRemote.address);
			}, 5000);
			return;
		}
		const rtp = parseRtpPacket(msg);
		if (!rtp) return;
		const userId = this.ssrcToUser.get(rtp.ssrc);
		if (!userId || userId === this.selfId) return;
		const decrypted = decryptTransport(rtp.header, rtp.payload, this.secretKey);
		if (!decrypted) return;
		// Reorder by RTP sequence BEFORE DAVE decrypt / Opus decode:
		// both are stateful per sender and scramble on reordered UDP.
		// Silence frames are part of the timeline (they advance seq);
		// dropping them collapsed timing and hid real gaps.
		if (this.receiveSsrc.get(userId) !== rtp.ssrc) {
			if (this.receiveSsrc.has(userId)) this.resetReceiveUser(userId);
			this.receiveSsrc.set(userId, rtp.ssrc);
		}
		let buffer = this.receiveBuffers.get(userId);
		if (!buffer) {
			buffer = new RtpReorderBuffer<Buffer>();
			this.receiveBuffers.set(userId, buffer);
		}
		const actions = buffer.push(rtp.seq, decrypted, Date.now());
		this.emitReceiveActions(userId, actions);
		this.armReceiveTimer(userId);
	}

	private armReceiveTimer(userId: string): void {
		const buffer = this.receiveBuffers.get(userId);
		if (!buffer?.hasGap || this.receiveTimers.has(userId)) return;
		const generation = this.voiceGeneration;
		const timer = setTimeout(() => {
			this.receiveTimers.delete(userId);
			// Stop condition: a timer armed before a move/leave must
			// not emit PLC into the new session (receive loop).
			if (generation !== this.voiceGeneration || this.phase !== 'connected') return;
			const buf = this.receiveBuffers.get(userId);
			if (!buf) return;
			this.emitReceiveActions(userId, buf.flushExpired(Date.now()));
			this.armReceiveTimer(userId);
		}, RTP_REORDER_WAIT_MS + 5);
		this.receiveTimers.set(userId, timer);
	}

	private resetReceiveUser(userId: string): void {
		const timer = this.receiveTimers.get(userId);
		if (timer) clearTimeout(timer);
		this.receiveTimers.delete(userId);
		this.receiveBuffers.delete(userId);
		this.receiveSsrc.delete(userId);
		this.lastRxPcm.delete(userId);
		this.consecutivePlc.delete(userId);
		const decoder = this.decoders.get(userId);
		if (decoder) {
			decoder.delete();
			this.decoders.delete(userId);
		}
	}

	private emitReceiveActions(userId: string, actions: Array<RtpReceiveAction<Buffer>>): void {
		for (const action of actions) {
			if (action.type === 'plc') {
				const n = this.consecutivePlc.get(userId) ?? 0;
				this.consecutivePlc.set(userId, n + 1);
				this.sendRxPcm(userId, buildPlcPcm(this.lastRxPcm.get(userId) ?? null, n));
				continue;
			}
			const encrypted = action.payload;
			if (encrypted.length === 3 && encrypted.equals(SILENCE_FRAME)) {
				// DAVE silence frame is plaintext by spec; emit real
				// silence PCM so the renderer timeline stays continuous.
				const silence = Buffer.alloc(960 * 2 * 2);
				this.consecutivePlc.set(userId, 0);
				this.lastRxPcm.set(userId, silence);
				this.sendRxPcm(userId, silence);
				continue;
			}
			let opus = encrypted;
			if (this.daveProtocolVersion > 0 && this.dave) {
				try {
					opus = this.dave.decrypt(userId, 0, encrypted);
				} catch {
					// Not yet keyed for this sender: conceal the frame
					// to keep the timeline, never guess plaintext.
					const n = this.consecutivePlc.get(userId) ?? 0;
					this.consecutivePlc.set(userId, n + 1);
					this.sendRxPcm(userId, buildPlcPcm(this.lastRxPcm.get(userId) ?? null, n));
					continue;
				}
			}
			let decoder = this.decoders.get(userId);
			if (!decoder) {
				const OpusScript = loadOpus();
				decoder = new OpusScript(48000, 2, 2049); // Application.AUDIO
				this.decoders.set(userId, decoder);
			}
			let pcm: Buffer;
			try {
				pcm = decoder.decode(opus);
			} catch {
				const n = this.consecutivePlc.get(userId) ?? 0;
				this.consecutivePlc.set(userId, n + 1);
				this.sendRxPcm(userId, buildPlcPcm(this.lastRxPcm.get(userId) ?? null, n));
				continue;
			}
			this.consecutivePlc.set(userId, 0);
			this.lastRxPcm.set(userId, Buffer.from(pcm));
			this.sendRxPcm(userId, pcm);
		}
	}

	private sendRxPcm(userId: string, pcm: Buffer): void {
		this.rxFrames++;
		if (this.sender && !this.sender.isDestroyed()) {
			this.sender.send('discord-voice-recv-pcm', {
				userId,
				buffer: pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength),
			});
		}
	}

	// Renderer Master OUT PCM: Int16LE stereo, 960 frames (20ms).
	sendPcm(buffer: ArrayBuffer): void {
		if (this.phase !== 'connected' || !this.udp || !this.udpRemote || !this.secretKey) return;
		if (this.selfMute) return;
		const pcm = Buffer.from(buffer);
		if (pcm.length !== 960 * 2 * 2) return;
		if (!this.encoder) {
			const OpusScript = loadOpus();
			this.encoder = new OpusScript(48000, 2, 2049); // Application.AUDIO
		}
		let opus: Buffer;
		try {
			opus = this.encoder.encode(pcm, 960);
		} catch {
			this.droppedFrames++;
			return;
		}
		this.sendOpusFrame(opus);
	}

	private sendOpusFrame(opus: Buffer): void {
		if (!this.udp || !this.udpRemote || !this.secretKey) return;
		let payload = opus;
		const isSilence = opus.length === 3 && opus.equals(SILENCE_FRAME);
		if (this.daveProtocolVersion > 0 && this.dave && !isSilence) {
			if (!this.dave.canEncrypt) {
				// E2EE-only: never leak plaintext while MLS is not ready.
				this.droppedFrames++;
				if (this.droppedFrames % 50 === 1) this.pushState();
				return;
			}
			try {
				payload = this.dave.encryptOpus(opus);
			} catch {
				this.droppedFrames++;
				return;
			}
		}
		if (!this.speaking && !isSilence) {
			this.speaking = true;
			this.sendVoiceJson(5, {speaking: 1, delay: 0, ssrc: this.ssrc});
		}
		this.lastTxAt = Date.now();
		const header = buildRtpHeader(this.rtpSeq, this.rtpTimestamp, this.ssrc);
		this.rtpSeq = (this.rtpSeq + 1) & 0xffff;
		this.rtpTimestamp = (this.rtpTimestamp + 960) >>> 0;
		const packet = encryptTransport(header, payload, this.secretKey, this.nonceCounter++);
		this.udp.send(packet, this.udpRemote.port, this.udpRemote.address);
		this.txFrames++;
		if (this.speakingTimer) clearTimeout(this.speakingTimer);
		this.speakingTimer = setTimeout(() => {
			if (!this.speaking) return;
			for (let i = 0; i < 5; i++) this.sendOpusFrame(Buffer.from(SILENCE_FRAME));
			this.speaking = false;
			this.sendVoiceJson(5, {speaking: 0, delay: 0, ssrc: this.ssrc});
		}, 200);
	}

	// ---- teardown ----

	private teardownVoiceTransport(): void {
		if (this.moveRecoveryTimer) clearTimeout(this.moveRecoveryTimer);
		this.moveRecoveryTimer = null;
		if (this.voiceHeartbeat) clearInterval(this.voiceHeartbeat);
		this.voiceHeartbeat = null;
		if (this.udpKeepalive) clearInterval(this.udpKeepalive);
		this.udpKeepalive = null;
		if (this.speakingTimer) clearTimeout(this.speakingTimer);
		this.speakingTimer = null;
		if (this.voiceWs) {
			try {
				this.voiceWs.close();
			} catch {
				/* already closed */
			}
			this.voiceWs = null;
		}
		if (this.udp) {
			try {
				this.udp.close();
			} catch {
				/* already closed */
			}
			this.udp = null;
		}
		this.udpRemote = null;
		this.secretKey = null;
		this.speaking = false;
		this.speakingUsers.clear();
		// Keep ssrc->user / recognized across voice move: existing
		// occupants do not re-send Speaking/ClientsConnect.
		this.pendingTransitions.clear();
		for (const decoder of this.decoders.values()) decoder.delete();
		this.decoders.clear();
		for (const timer of this.receiveTimers.values()) clearTimeout(timer);
		this.receiveTimers.clear();
		this.receiveBuffers.clear();
		this.receiveSsrc.clear();
		this.lastRxPcm.clear();
		this.consecutivePlc.clear();
	}

	private teardownVoice(): void {
		this.activeServerKey = null;
		this.pendingSessionId = null;
		this.pendingServer = null;
		this.teardownVoiceTransport();
		if (this.encoder) {
			this.encoder.delete();
			this.encoder = null;
		}
		this.dave = null;
		this.daveProtocolVersion = 0;
	}

	private teardownGateway(): void {
		this.teardownVoice();
		if (this.gatewayHeartbeat) clearInterval(this.gatewayHeartbeat);
		this.gatewayHeartbeat = null;
		if (this.gateway) {
			try {
				this.gateway.close();
			} catch {
				/* already closed */
			}
			this.gateway = null;
		}
		this.gatewayReady = false;
		this.gatewayPromise = null;
		this.voiceStates.clear();
	}
}

const session = new DiscordVoiceSession();

export function registerDiscordVoiceHandlers(): void {
	ipcMain.handle(
		'discord-voice-join',
		async (
			event,
			args: {token: string; guildId: string; channelId: string; selfMute?: boolean; selfDeaf?: boolean},
		): Promise<DiscordVoiceState> => session.join(event.sender, args),
	);
	ipcMain.handle('discord-voice-connect-gateway', async (event, args: {token: string; guildId?: string}): Promise<DiscordVoiceState> => session.connectGateway(event.sender, args));
	ipcMain.handle('discord-voice-leave', async (): Promise<DiscordVoiceState> => session.leave());
	ipcMain.handle(
		'discord-voice-self-state',
		async (_event, args: {selfMute?: boolean; selfDeaf?: boolean}): Promise<DiscordVoiceState> =>
			session.setSelfMuteDeaf(args),
	);
	ipcMain.handle('discord-voice-disconnect', async (): Promise<DiscordVoiceState> => session.disconnect());
	ipcMain.handle('discord-voice-state-get', async (): Promise<DiscordVoiceState> => session.state());
	ipcMain.on('discord-voice-send-pcm', (_event, buffer: ArrayBuffer) => {
		session.sendPcm(buffer);
	});
}
