// SPDX-License-Identifier: AGPL-3.0-or-later

import {createRequire} from 'node:module';
import {ipcMain, type WebContents} from 'electron';

// ASIO input bridge (io build35要望). The native @fluxer/win-asio-input
// addon enumerates drivers from HKLM\SOFTWARE\ASIO and captures the
// first two input channels; this module owns the IPC surface and pumps
// PCM to the renderer that started the session.
//
// Renderer contract (for the engine input-source integration):
//   listAsioDrivers() -> {platform, nativeBridge, reason, drivers}
//     drivers: [{id: CLSID string, name}] — feed through
//     callUiCore sanitizeAsioDrivers / assessAsioSupport with
//     nativeBridge as-is; never invent availability.
//   startAsioInput({driverId}) -> {sessionId, driverName,
//     inputChannels, inputChannelNames, bufferSize, sampleRate: 48000,
//     channels: 2, nativeSampleRate}
//   onAsioInputFrame(cb): cb({sessionId, sampleRate: 48000,
//     channels: 2, samples: ArrayBuffer}) where samples is interleaved
//     stereo Float32LE, ~10 ms cadence, variable frame count.
//   onAsioInputError(cb): cb({sessionId, message}) — session ended.
//   onAsioInputStats(cb): cb({sessionId, running, bufferSwitchCount,
//     framesReceived, droppedFrames, nativeSampleRate, resetRequested})
//     every 500 ms even when no PCM frames flow, so the renderer can
//     separate a driver that never calls bufferSwitch from silent
//     channels and from renderer-side gaps (add45).
//   stopAsioInput({sessionId}) -> boolean
// One session at a time (ASIO drivers are exclusive); starting a second
// is an explicit error. Frames go only to the starting renderer and the
// session stops when that renderer is destroyed.

export interface AsioDriverInfo {
	id: string;
	name: string;
	description?: string | null;
}

export interface AsioDriverListResult {
	platform: string;
	nativeBridge: boolean;
	reason: string | null;
	drivers: Array<AsioDriverInfo>;
}

export interface AsioStartResult {
	sessionId: number;
	driverName: string;
	inputChannels: number;
	inputChannelNames: Array<string>;
	bufferSize: number;
	sampleRate: 48000;
	channels: 2;
	nativeSampleRate: number;
}

interface AsioNativeModule {
	isSupported: () => boolean;
	listDrivers: () => Array<AsioDriverInfo>;
	startCapture: (clsid: string) => Omit<AsioStartResult, 'channels'>;
	drainSamples: (sessionId: number, maxFrames: number) => Buffer;
	getStats: (sessionId: number) => {
		sessionId: number;
		running: boolean;
		bufferSwitchCount: number;
		framesReceived: number;
		droppedFrames: number;
		nativeSampleRate: number;
		resetRequested: boolean;
	};
	stopCapture: (sessionId: number) => boolean;
}

const requireModule = createRequire(import.meta.url);
let nativeModule: AsioNativeModule | null | undefined;
let nativeLoadError: string | null = null;

function loadNative(): AsioNativeModule | null {
	if (nativeModule === undefined) {
		if (process.platform !== 'win32') {
			nativeModule = null;
			nativeLoadError = 'ASIOはWindows専用のドライバ方式のため、このOSでは使えません';
		} else {
			try {
				const loaded = requireModule('@fluxer/win-asio-input') as AsioNativeModule;
				if (
					typeof loaded.isSupported !== 'function' ||
					typeof loaded.listDrivers !== 'function' ||
					typeof loaded.startCapture !== 'function' ||
					typeof loaded.drainSamples !== 'function' ||
					typeof loaded.stopCapture !== 'function'
				) {
					nativeLoadError = 'ASIOネイティブモジュールが不完全です';
					nativeModule = null;
				} else {
					nativeModule = loaded;
				}
			} catch (error) {
				nativeLoadError = `ASIOネイティブモジュールを読み込めません: ${error instanceof Error ? error.message : String(error)}`;
				nativeModule = null;
			}
		}
	}
	return nativeModule;
}

export function listAsioDrivers(): AsioDriverListResult {
	const native = loadNative();
	if (!native) {
		return {platform: process.platform, nativeBridge: false, reason: nativeLoadError, drivers: []};
	}
	try {
		const drivers = native
			.listDrivers()
			.filter((d) => typeof d?.id === 'string' && d.id && typeof d?.name === 'string')
			.map((d) => ({id: d.id, name: d.name || d.id, description: d.description ?? null}));
		return {platform: process.platform, nativeBridge: true, reason: null, drivers};
	} catch (error) {
		return {
			platform: process.platform,
			nativeBridge: false,
			reason: `ASIOドライバ一覧を取得できません: ${error instanceof Error ? error.message : String(error)}`,
			drivers: [],
		};
	}
}

const CLSID_PATTERN = /^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$/;
const PUMP_INTERVAL_MS = 10;
const PUMP_MAX_FRAMES = 4800; // 100 ms at 48 kHz; bounds one IPC payload.

interface ActiveSession {
	sessionId: number;
	sender: WebContents;
	timer: ReturnType<typeof setInterval>;
	onSenderDestroyed: () => void;
	resetNotified: boolean;
	lastStatsSentAtMs: number;
}

let activeSession: ActiveSession | null = null;

function stopActiveSession(notifyError: string | null): boolean {
	const session = activeSession;
	if (!session) return false;
	activeSession = null;
	clearInterval(session.timer);
	session.sender.removeListener('destroyed', session.onSenderDestroyed);
	let stopped = false;
	try {
		stopped = loadNative()?.stopCapture(session.sessionId) ?? false;
	} catch {
		stopped = false;
	}
	if (notifyError && !session.sender.isDestroyed()) {
		session.sender.send('asio-input:error', {sessionId: session.sessionId, message: notifyError});
	}
	return stopped;
}

function startAsioInput(sender: WebContents, driverId: unknown): AsioStartResult {
	if (typeof driverId !== 'string' || !CLSID_PATTERN.test(driverId)) {
		throw new Error('ASIOドライバID（CLSID）が不正です');
	}
	if (activeSession) {
		throw new Error('ASIO入力は既に開始されています（同時セッションは1つまでです）');
	}
	const native = loadNative();
	if (!native) {
		throw new Error(nativeLoadError ?? 'ASIOネイティブモジュールを利用できません');
	}
	const started = native.startCapture(driverId);
	const session: ActiveSession = {
		sessionId: started.sessionId,
		sender,
		timer: setInterval(() => pumpFrames(session), PUMP_INTERVAL_MS),
		onSenderDestroyed: () => {
			if (activeSession === session) stopActiveSession(null);
		},
		resetNotified: false,
		lastStatsSentAtMs: 0,
	};
	activeSession = session;
	sender.once('destroyed', session.onSenderDestroyed);
	return {...started, sampleRate: 48000, channels: 2};
}

function pumpFrames(session: ActiveSession): void {
	if (activeSession !== session) return;
	const native = loadNative();
	if (!native) {
		stopActiveSession('ASIOネイティブモジュールを利用できません');
		return;
	}
	try {
		// Periodic native stats even when no PCM flows (add45):
		// bufferSwitchCount frozen + no frames = driver-side stall;
		// bufferSwitch advancing + silent PCM = silent channels.
		const statsNow = Date.now();
		if (statsNow - session.lastStatsSentAtMs >= 500 && !session.sender.isDestroyed()) {
			session.lastStatsSentAtMs = statsNow;
			try {
				session.sender.send('asio-input:stats', native.getStats(session.sessionId));
			} catch {
				/* getStats failure is handled by the reset check below */
			}
		}
		// A driver reset request (device unplugged, rate changed in the
		// control panel) ends the session explicitly; the renderer
		// restarts it if the source is still selected. Continuing to
		// drain a reset driver would present silence as a live input.
		if (!session.resetNotified) {
			const stats = native.getStats(session.sessionId);
			if (stats.resetRequested) {
				session.resetNotified = true;
				stopActiveSession('ASIOドライバからリセット要求がありました（機器の切断・設定変更の可能性があります）');
				return;
			}
			if (!stats.running) {
				stopActiveSession('ASIO入力が停止しました');
				return;
			}
		}
		const pcm = native.drainSamples(session.sessionId, PUMP_MAX_FRAMES);
		if (pcm.byteLength === 0 || session.sender.isDestroyed()) return;
		session.sender.send('asio-input:frame', {
			sessionId: session.sessionId,
			sampleRate: 48000,
			channels: 2,
			samples: pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength),
		});
	} catch (error) {
		stopActiveSession(
			`ASIO入力の取得に失敗しました: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function registerAsioInputHandlers(): void {
	ipcMain.handle('asio-list-drivers', async (): Promise<AsioDriverListResult> => listAsioDrivers());
	ipcMain.handle(
		'asio-start-input',
		async (event, args: {driverId: string}): Promise<AsioStartResult> =>
			startAsioInput(event.sender, args?.driverId),
	);
	ipcMain.handle('asio-stop-input', async (_event, args: {sessionId: number}): Promise<boolean> => {
		if (!activeSession || activeSession.sessionId !== args?.sessionId) return false;
		return stopActiveSession(null);
	});
	ipcMain.handle('asio-get-stats', async (_event, args: {sessionId: number}) => {
		const native = loadNative();
		if (!native || typeof args?.sessionId !== 'number') return null;
		try {
			return native.getStats(args.sessionId);
		} catch {
			return null;
		}
	});
}

export function cleanupAsioInput(): void {
	stopActiveSession(null);
}
