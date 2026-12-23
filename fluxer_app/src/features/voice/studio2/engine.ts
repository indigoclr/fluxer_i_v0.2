// SPDX-License-Identifier: AGPL-3.0-or-later
// studio2 実エンジン: 画面のチェーン順そのままに処理するミキサーグラフ。
// 固定モノラル/追加入力 -> 入力プリアンプ -> インサート(iEQ/iGATE/iCOMP/iLIMIT)
// -> フェーダー -> パン -> ミュート -> Bus/Master -> Master OUT。
// アウトプットプリは付けない(io指示で本体・配線・保存項目まで除去)。
//
// AF1閉鎖: studio2は自前のAudioContextも自前のマイク捕捉も別publishも持たない。
// - 通話中: 土台VoiceInputProcessorが単一入力AudioContext(48kHz lease)内で
//   本グラフを構築し、土台入力グラフ出力 -> 固定モノラル入力、
//   Master OUT -> processor destination と配線する。Master OUTはその
//   processedTrackとして既存の単一マイクpublish経路でLiveKitへ送られる。
// - 通話外プレビュー: 同じ入力AudioContext leaseを借りてグラフを構築し
//   マイクを固定入力へ接続する(別contextは作らない)。
// - ミキサーは常に経由する。有効/無効の概念も迂回経路も存在せず、
//   Master OUTだけが送信される。

import {
	acquireVoiceInputContext,
	type VoiceInputContextLease,
} from '@app/features/voice/engine/VoiceInputAudioContext';
import {getProtectedLocalStorage} from '@app/features/platform/state/ProtectedWebStorage';
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {captureAppAudioStream, captureSystemAudioStream} from '@app/features/voice/utils/AppAudioCapture';
import {SafetyValve, sampleRateGuard} from './core.mjs';
import {recordDebugAction} from './debugLogger';
import {
	ASIO_SIGNAL_THRESHOLD_DBFS,
	ASIO_STALL_CONTENTION_HINT,
	ASIO_STALL_MS,
	asioContentionGuidance,
	classifyAsioSignal,
	formatAsioStatus,
	parseAsioSource,
	type AsioStatusSnapshot,
} from './callUiCore.mjs';
import {fixedMonoSourceForDeviceId} from './sheetCore.mjs';

export interface EngineTrackConfig {
	id: string;
	kind: 'fixed-mono' | 'extra-stereo' | 'bus' | 'master';
	inputPreampPercent: number;
	faderDb: number;
	pan: number; // -50..50
	muted: boolean;
	soloed: boolean;
	soloSafe?: boolean;
	off?: boolean;
	monitor?: boolean;
	panLeft?: number;
	panRight?: number;
	inserts: Array<{
		plugin: string;
		bypassed: boolean;
		inactive?: boolean;
		// VST3 identity: bundle path + class ID (WaveShell inner plugins are
		// resolved by class ID, never by name or index). State is the
		// plugin's own component/controller state, base64.
		vstPath?: string;
		vstClassId?: string;
		vstState?: {componentState: string | null; controllerState: string | null};
	}>;
	// PT send bank A-E: each slot is unassigned (dest null) or assigned to
	// the Bus. Assignment, level, pan, pre/post and mute are per slot.
	sends: Array<SendSlotConfig>;
	inputSource?: string;
	outputDest?: string;
}

export const STUDIO_PROFILE_STORAGE_KEY = 'studio2-profile-v1';

// Single profile owner: every writer (tracks, plugin params, Discord token,
// VST state) goes through load/update here so one surface can never clobber
// another surface's keys.
//
// Write failure must never be silent or permanent (build31 NG: built-in
// plugin parameters were neither saved nor audible): the old code refused
// every write forever once the stored profile was corrupt, and callers
// ignore the boolean, so knob edits vanished and refreshPluginParams
// re-read the old values. Now a corrupt profile is quarantined byte for
// byte under a backup key (nothing is erased blindly; the token inside a
// corrupt profile was already unreadable) and writing recovers, a quota
// failure prunes the disposable debug log and retries once, and any
// remaining failure is recorded on lastStudioProfileWriteError so the
// facade can surface it in the panel warning line.
//
// Storage backend (build32 NG, the actual root cause): PROD builds delete
// the window localStorage property (ProtectedWebStorage.installBrowserStorageAccess-
// Protection) and the whole codebase reads storage through the captured
// getProtectedLocalStorage() backend. This module used the window property directly,
// directly, so in the shipped build every profile read returned {} and
// every write threw into the catches below: plugin params, tracks and VST
// slot/state never persisted and refreshPluginParams re-read defaults
// (knobs inaudible, popup reopened at defaults). NOTE: the earlier
// claim that this silenced the mic via a default iGATE was retracted
// (io: iGATE was not inserted; empty-profile defaults are unity and
// the audio-proof run correlates 1.0). Dev and
// virtual runs keep the window property, so it only failed on real builds.
function studioStorage(): Storage {
	const storage = getProtectedLocalStorage();
	if (!storage) throw new Error('設定ストレージを利用できません');
	return storage;
}
export type StudioProfile = Record<string, unknown>;
export const STUDIO_PROFILE_QUARANTINE_KEY = 'studio2-profile-v1-corrupt-backup';
// Disposable debug log (debugLogger.ts owns the key): pruned first when
// storage quota blocks a profile write, never the profile itself.
const DEBUG_LOG_STORAGE_KEY = 'studio2-debug-log-v1';
export let lastStudioProfileWriteError: string | null = null;
let lastStudioProfileCorrupt = false;
export function studioProfileCorruptDetected(): boolean { return lastStudioProfileCorrupt; }

function quarantineCorruptStudioProfile(raw: string): void {
	try {
		// Latest corrupt bytes win: keeping only the first corruption
		// hid every later one.
		studioStorage().setItem(STUDIO_PROFILE_QUARANTINE_KEY, raw);
	} catch {
		// Quarantine is best-effort; recovery of the live profile wins.
	}
}

export function loadStudioProfile(): StudioProfile {
	try {
		const raw = studioStorage().getItem(STUDIO_PROFILE_STORAGE_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			lastStudioProfileCorrupt = false;
			return parsed as StudioProfile;
		}
		lastStudioProfileCorrupt = true;
		return {};
	} catch {
		lastStudioProfileCorrupt = true;
		return {};
	}
}
export function updateStudioProfile(mutator: (profile: StudioProfile) => void): boolean {
	let profile: StudioProfile = {};
	try {
		const raw = studioStorage().getItem(STUDIO_PROFILE_STORAGE_KEY);
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
					throw new Error('profile is not an object');
				}
				profile = parsed as StudioProfile;
			} catch {
				// Corrupt profile: preserve the bytes in quarantine and
				// recover with a fresh profile instead of refusing every
				// future write (plugin params / VST state / token).
				quarantineCorruptStudioProfile(raw);
				profile = {};
			}
		}
		mutator(profile);
	} catch (error) {
		lastStudioProfileWriteError = error instanceof Error ? error.message : String(error);
		return false;
	}
	let serialized: string;
	try {
		serialized = JSON.stringify(profile);
	} catch (error) {
		lastStudioProfileWriteError = error instanceof Error ? error.message : String(error);
		return false;
	}
	try {
		studioStorage().setItem(STUDIO_PROFILE_STORAGE_KEY, serialized);
	} catch {
		// Quota: the debug log is disposable, the profile is not. Prune
		// it and retry the exact same write once.
		try {
			studioStorage().removeItem(DEBUG_LOG_STORAGE_KEY);
			studioStorage().setItem(STUDIO_PROFILE_STORAGE_KEY, serialized);
		} catch (error) {
			lastStudioProfileWriteError = `設定を保存できません: ${error instanceof Error ? error.message : String(error)}`;
			return false;
		}
	}
	lastStudioProfileWriteError = null;
	return true;
}

// [send-pure:start] Pure send rules (no AudioContext): the graph below and
// real-device-ng-add6.test.mjs both execute exactly this block.
export interface SendSlotConfig {
	dest: 'bus' | null;
	levelDb: number; // -60 (silent) .. +12; a newly assigned send starts silent
	pan: number; // -50 (L) .. 50 (R), 0 = center
	preFader: boolean; // true: tap insertOut (pre fader); false: tap muteGain (post fader/pan/mute)
	muted: boolean;
}

export const SEND_SLOT_COUNT = 5; // A-E

export const dbToGain = (db: number): number => (db <= -60 ? 0 : 10 ** (db / 20));

export const emptySendSlot = (): SendSlotConfig => ({
	dest: null,
	levelDb: -60,
	pan: 0,
	preFader: false,
	muted: false,
});

export const emptySends = (): Array<SendSlotConfig> =>
	Array.from({length: SEND_SLOT_COUNT}, () => emptySendSlot());

const clampSendLevel = (db: unknown): number =>
	typeof db === 'number' && Number.isFinite(db) ? Math.min(12, Math.max(-60, db)) : -60;
const clampSendPan = (pan: unknown): number =>
	typeof pan === 'number' && Number.isFinite(pan) ? Math.min(50, Math.max(-50, pan)) : 0;

// Normalize a saved sends array to exactly A-E valid slots. Legacy profiles
// (single fixed Bus slider: sendToBusDb / sendBypassBus) migrate to slot A
// when the old level was audible; -60 meant unassigned/silent, so it stays
// empty. The legacy keys themselves are dropped by the current-shape
// profile filter at load time.
export function normalizeSends(
	saved: unknown,
	legacy?: {sendToBusDb?: unknown; sendBypassBus?: unknown} | null,
): Array<SendSlotConfig> {
	if (Array.isArray(saved)) {
		return Array.from({length: SEND_SLOT_COUNT}, (_, i) => {
			const slot = saved[i] as Partial<SendSlotConfig> | undefined;
			if (!slot || slot.dest !== 'bus') return emptySendSlot();
			return {
				dest: 'bus' as const,
				levelDb: clampSendLevel(slot.levelDb),
				pan: clampSendPan(slot.pan),
				preFader: slot.preFader === true,
				muted: slot.muted === true,
			};
		});
	}
	const sends = emptySends();
	const legacyDb = legacy?.sendToBusDb;
	if (typeof legacyDb === 'number' && legacyDb > -60) {
		// The old fixed send tapped post-mute (muteGain), so it migrates post-fader.
		sends[0] = {
			dest: 'bus',
			levelDb: clampSendLevel(legacyDb),
			pan: 0,
			preFader: false,
			muted: legacy?.sendBypassBus === true,
		};
	}
	return sends;
}

// Where a slot taps the strip, or null when it must not reach the Bus at
// all: unassigned, or the Bus/Master strip itself (self-feedback guard).
export function sendTapPoint(
	slot: SendSlotConfig,
	kind: EngineTrackConfig['kind'],
): 'pre' | 'post' | null {
	if (slot.dest !== 'bus' || kind === 'bus' || kind === 'master') return null;
	return slot.preFader ? 'pre' : 'post';
}

// Send gain actually applied in the graph: No Send, send mute and a
// track-off (inactive) strip are all silent regardless of level.
export function sendGainValue(
	slot: SendSlotConfig,
	kind: EngineTrackConfig['kind'],
	trackOff = false,
): number {
	if (sendTapPoint(slot, kind) === null || slot.muted || trackOff) return 0;
	return dbToGain(slot.levelDb);
}

// Known-signal model of what reaches the Bus input from one slot, given the
// amplitude at insertOut (pan centered). Pre-fader
// ignores the strip fader and mute/solo audibility; post-fader follows both.
export function sendSignalAmplitude(args: {
	slot: SendSlotConfig;
	kind: EngineTrackConfig['kind'];
	trackOff?: boolean;
	inputAmplitude: number;
	faderDb: number;
	trackAudible: boolean;
}): number {
	const gain = sendGainValue(args.slot, args.kind, args.trackOff === true);
	if (gain === 0) return 0;
	if (args.slot.preFader) return args.inputAmplitude * gain;
	return args.trackAudible ? args.inputAmplitude * dbToGain(args.faderDb) * gain : 0;
}
// [send-pure:end]

// [meter-pure:start] Pure meter rules (no AudioContext): the graph/panel
// below and real-device-ng-add7.test.mjs both execute exactly this block.
// Meter refresh is fixed at 30 FPS. Peak hold is finalized as
// Pro Tools Peak Hold "Infinite" (08 material 2026-12-21, protools-peak-hold):
// the held peak never decays with time, a meter click clears that strip,
// Alt+click clears every strip. Clip indication / safety valve are a
// separate path and never use the held peak.
export const METER_FPS = 30;
export const METER_INTERVAL_MS = 1000 / METER_FPS;
export const PEAK_HOLD_SECONDS = Infinity;

export function channelPeakDbfs(samples: Iterable<number>): number {
	let peak = 0;
	for (const v of samples) peak = Math.max(peak, Math.abs(v));
	return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
}

export function stereoPeakDbfs(
	left: Iterable<number>,
	right: Iterable<number>,
): {left: number; right: number} {
	return {left: channelPeakDbfs(left), right: channelPeakDbfs(right)};
}

// Infinity-second hold: time never lowers the held peak.
export function updatePeakHold(heldDb: number, currentDb: number): number {
	return Math.max(heldDb, currentDb);
}
// [meter-pure:end]


// [master-out-pure:start] Pure Master OUT stereo model (no AudioContext):
// the graph below and real-device-ng-add8.test.mjs both execute exactly
// this block. Master OUT is a single 48kHz stereo send; L and R must
// stay separated from track dual pan through Master dual pan to the
// output. A mono fold at any hop would make L==R for an L-only signal.
//
// Equal-power pan law (StereoPannerNode): a mono channel panned by
// p (-1..1) contributes cos((p+1)*pi/4) to L and sin((p+1)*pi/4) to R.
// Dual pan routes the L channel through panLeft and the R channel
// through panRight and sums them; Master dual pan does the same again.
export function panChannelGains(pan: number): {left: number; right: number} {
	const p = Math.min(1, Math.max(-1, pan / 50));
	const angle = ((p + 1) * Math.PI) / 4;
	return {left: Math.cos(angle), right: Math.sin(angle)};
}

// Fixed-mono pan is LINEAR with unity at center (spec reference peak:
// one-sided input, preamp 100%, fader 0dB, pan center => Master peak =
// input peak, L=R). Equal-power would lose -3dB at center; dual pan for
// stereo strips keeps the StereoPanner law above. core.mjs
// linearPanGains/processTrackFrame use the same law (pan -1..1 there,
// -50..50 here).
export function linearPanGains(pan: number): {left: number; right: number} {
	const p = Math.min(1, Math.max(-1, pan / 50));
	return {left: p > 0 ? 1 - p : 1, right: p < 0 ? 1 + p : 1};
}

export function dualPanStereo(
	left: number,
	right: number,
	panLeft: number,
	panRight: number,
): {left: number; right: number} {
	const l = panChannelGains(panLeft);
	const r = panChannelGains(panRight);
	return {left: left * l.left + right * r.left, right: left * l.right + right * r.right};
}

export function masterOutStereoSignal(args: {
	left: number;
	right: number;
	panLeft: number;
	panRight: number;
	masterPanLeft: number;
	masterPanRight: number;
	// Fixed-mono strip: one mono source (amplitude = left) panned once.
	monoPan?: number;
}): {left: number; right: number} {
	const strip =
		args.monoPan === undefined
			? dualPanStereo(args.left, args.right, args.panLeft, args.panRight)
			: (() => {
					const g = linearPanGains(args.monoPan);
					return {left: args.left * g.left, right: args.left * g.right};
				})();
	return dualPanStereo(strip.left, strip.right, args.masterPanLeft, args.masterPanRight);
}
// [master-out-pure:end]

// [mic-preamp-pure:start]
// Single owner for mic gain: VoiceSettings
// inputVolume (settings slider / menus / mic test). The fixed-mono
// strip preamp is a view of that value, never a second stored value;
// other strips keep their own preamp. Legacy profile values for
// fixed-mono are dropped on load and never written back.
export function resolveMicPreampPercent(kind: EngineTrackConfig['kind'], saved: unknown, inputVolume: number): number {
	const clamp = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(200, Math.max(0, v)) : 100);
	// Bus/Master have no input preamp at all (wiring and saved item
	// removed; legacy saved values are dropped, never read back).
	if (kind === 'bus' || kind === 'master') return 100;
	return kind === 'fixed-mono' ? clamp(inputVolume) : clamp(saved);
}
export function stripMicPreampForSave<
	T extends {id: string; inputPreampPercent?: number; inputSource?: string},
>(tracks: Array<T>): Array<Omit<T, 'inputPreampPercent' | 'inputSource'> | T> {
	return tracks.map((t) => {
		// Only extra-stereo owns a stored preamp. Fixed-mono mirrors
		// VoiceSettings; Bus/Master have none.
		if (t.id === 'extra-stereo') return t;
		const {inputPreampPercent, ...rest} = t;
		// Fixed-mono input device is owned by VoiceSettings
		// inputDeviceId (io build35): never store a second copy in
		// the profile, or mixer and Fluxer settings drift apart.
		if (t.id === 'fixed-mono') {
			const {inputSource, ...withoutSource} = rest;
			return withoutSource;
		}
		return rest;
	});
}
// [mic-preamp-pure:end]

// [tx-gain-pure:start] Pure TX gain rules: engine + add41 test execute
// exactly this block (with [send-pure] above it).
// ソロ: いずれかがソロなら、ソロでない非Masterは無音。ミュートは常に優先。
export function effectiveAudible(
	tracks: Array<EngineTrackConfig>,
	track: EngineTrackConfig,
	monitorSoloBypass = false,
): boolean {
	if (track.off) return false;
	if (track.muted) return false;
	if (track.kind === 'master') return true;
	const anySolo = tracks.some((t) => t.soloed && !t.off && t.kind !== 'master');
	// Monitor (I) is a preview concept: it must not bypass solo on
	// the publish/TX path.
	return !anySolo || track.soloed || track.soloSafe === true || (monitorSoloBypass && track.monitor === true);
}

// Effective mic transmit gain (dB) of the visible chain with NO
// inserts. Every live path from the fixed mic to Master OUT is a
// contribution: direct (fixed -> Master, or fixed -> Bus -> Master
// when OUT=Bus) plus each send slot A-E (fixed -> Bus -> Master).
// Paths carry the SAME source signal, so they sum coherently in
// linear amplitude at Bus/Master input: combined = 20log10(sum of
// path linear gains), never the loudest path alone. The old max()
// model hid exactly the double-path summing io measured (表示
// フェーダー0なのに実効12.0dB・段差+13.9dB): with direct + sends
// live, the sum exceeds every displayed fader. Each contribution is
// named (slot/tap/level/Bus/Master terms) so the log can separate
// intended send summing from an unintended double path by reading
// which paths are live, instead of guessing. Pan is reported but
// the nominal gain is center-pan (known-signal proof is center).
export interface MicTxContribution {
	path: string; // 'direct' | 'sendA'..'sendE'
	live: boolean;
	reason: string | null; // why silent, when not live
	tap: 'pre' | 'post' | null;
	levelDb: number | null; // send level (direct: null)
	route: string; // 'Master' | 'Bus->Master'
	gainDb: number; // -Infinity when silent
}
export interface MicTxGainBreakdown {
	preampDb: number;
	inputVolumePercent: number;
	fixedFaderDb: number;
	fixedPan: number;
	outputDest: string;
	busFaderDb: number | null;
	busAudible: boolean;
	busPanLeft: number | null;
	busPanRight: number | null;
	masterFaderDb: number;
	contributions: Array<MicTxContribution>;
	combinedDb: number; // coherent linear sum of live paths
}
export function micTxGainBreakdown(
	configs: Array<EngineTrackConfig>,
	inputVolumePercent: number,
	safetyMuted = false,
): MicTxGainBreakdown {
	const fixed = configs.find((c) => c.kind === 'fixed-mono');
	const master = configs.find((c) => c.kind === 'master');
	const bus = configs.find((c) => c.kind === 'bus');
	const preamp = Math.min(200, Math.max(0, inputVolumePercent)) / 100;
	const preampDb = preamp > 0 ? 20 * Math.log10(preamp) : -Infinity;
	const base: MicTxGainBreakdown = {
		preampDb,
		inputVolumePercent,
		fixedFaderDb: fixed?.faderDb ?? 0,
		fixedPan: fixed?.pan ?? 0,
		outputDest: fixed?.outputDest ?? '?',
		busFaderDb: bus?.faderDb ?? null,
		busAudible: bus ? effectiveAudible(configs, bus) : false,
		busPanLeft: bus?.panLeft ?? null,
		busPanRight: bus?.panRight ?? null,
		masterFaderDb: master?.faderDb ?? 0,
		contributions: [],
		combinedDb: -Infinity,
	};
	if (!fixed || !master) return base;
	const masterAudible = effectiveAudible(configs, master);
	const fixedAudible = effectiveAudible(configs, fixed);
	const busAudible = base.busAudible;
	const dead = (path: string, reason: string, tap: MicTxContribution['tap'], levelDb: number | null, route: string): MicTxContribution =>
		({path, live: false, reason, tap, levelDb, route, gainDb: -Infinity});
	// Direct path.
	if (safetyMuted) {
		base.contributions.push(dead('direct', '安全弁ミュート', null, null, fixed.outputDest));
	} else if (preamp <= 0) {
		base.contributions.push(dead('direct', '入力音量0%', null, null, fixed.outputDest));
	} else if (!masterAudible) {
		base.contributions.push(dead('direct', 'Master無音', null, null, fixed.outputDest));
	} else if (!fixedAudible) {
		base.contributions.push(dead('direct', '固定トラック無音(ミュート/ソロ/オフ)', null, null, fixed.outputDest));
	} else if (fixed.outputDest === 'Bus' && (!bus || !busAudible)) {
		base.contributions.push(dead('direct', 'Bus無音', null, null, 'Bus->Master'));
	} else {
		const viaBus = fixed.outputDest === 'Bus';
		base.contributions.push({
			path: 'direct', live: true, reason: null, tap: null, levelDb: null,
			route: viaBus ? 'Bus->Master' : 'Master',
			gainDb: preampDb + fixed.faderDb + (viaBus ? (bus?.faderDb ?? 0) : 0) + master.faderDb,
		});
	}
	// Send slots A-E, always all five named (unassigned included).
	normalizeSends(fixed.sends).forEach((slot, i) => {
		const path = `send${'ABCDE'[i]}`;
		const tap = sendTapPoint(slot, fixed.kind);
		if (!tap) {
			base.contributions.push(dead(path, '未割当', null, null, 'Bus->Master'));
		} else if (slot.muted) {
			base.contributions.push(dead(path, 'センドミュート', tap, slot.levelDb, 'Bus->Master'));
		} else if (slot.levelDb <= -60) {
			base.contributions.push(dead(path, 'センドレベル-60dB(無音)', tap, slot.levelDb, 'Bus->Master'));
		} else if (safetyMuted || fixed.off) {
			base.contributions.push(dead(path, safetyMuted ? '安全弁ミュート' : '固定トラックオフ', tap, slot.levelDb, 'Bus->Master'));
		} else if (preamp <= 0 || !masterAudible || !bus || !busAudible) {
			base.contributions.push(dead(path, preamp <= 0 ? '入力音量0%' : !masterAudible ? 'Master無音' : 'Bus無音', tap, slot.levelDb, 'Bus->Master'));
		} else if (tap === 'post' && !fixedAudible) {
			base.contributions.push(dead(path, 'post-faderで固定トラック無音', tap, slot.levelDb, 'Bus->Master'));
		} else {
			base.contributions.push({
				path, live: true, reason: null, tap, levelDb: slot.levelDb, route: 'Bus->Master',
				gainDb: preampDb + (tap === 'post' ? fixed.faderDb : 0) + slot.levelDb + bus.faderDb + master.faderDb,
			});
		}
	});
	const linearSum = base.contributions
		.filter((c) => c.live)
		.reduce((sum, c) => sum + 10 ** (c.gainDb / 20), 0);
	base.combinedDb = linearSum > 0 ? 20 * Math.log10(linearSum) : -Infinity;
	return base;
}
export function effectiveMicTxGainDb(
	configs: Array<EngineTrackConfig>,
	inputVolumePercent: number,
	safetyMuted = false,
): number {
	return micTxGainBreakdown(configs, inputVolumePercent, safetyMuted).combinedDb;
}
export function formatMicTxGainBreakdown(b: MicTxGainBreakdown): string {
	const db = (v: number | null) => (v === null ? '?' : Number.isFinite(v) ? `${v.toFixed(1)}dB` : '無音');
	const paths = b.contributions.map((c) => {
		const tap = c.tap ? ` tap=${c.tap === 'pre' ? 'pre-fader' : 'post-fader'}` : '';
		const level = c.levelDb !== null ? ` level=${db(c.levelDb)}` : '';
		return c.live
			? `${c.path}[${c.route}${tap}${level} 寄与${db(c.gainDb)}]`
			: `${c.path}[無音:${c.reason ?? '?'}${tap}${level}]`;
	}).join(' ');
	return `入力音量${b.inputVolumePercent}%(プリ${db(b.preampDb)}) 固定フェーダー${db(b.fixedFaderDb)} pan${b.fixedPan} ` +
		`出力先${b.outputDest} Bus[フェーダー${db(b.busFaderDb)} ${b.busAudible ? '可聴' : '無音'} panL${b.busPanLeft ?? '?'}/panR${b.busPanRight ?? '?'}] ` +
		`Masterフェーダー${db(b.masterFaderDb)} ${paths} 合算実効${db(b.combinedDb)}(同信号の線形合算)`;
}
// [tx-gain-pure:end]
// Below this, normal speech (RMS ~-26dBFS) lands under the audible
// band while still lighting the green speaking indicator.
export const TX_GAIN_WARN_DB = -20;

const defaultTrack = (id: string, kind: EngineTrackConfig['kind']): EngineTrackConfig => ({
	id,
	kind,
	inputPreampPercent: 100,
	faderDb: 0,
	pan: 0,
	muted: false,
	soloed: false,
	soloSafe: false,
	off: false,
	monitor: false,
	panLeft: -50,
	panRight: 50,
	inserts: Array.from({length: 10}, () => ({plugin: 'なし', bypassed: false})),
	sends: emptySends(),
	// Extra input defaults to ─ (未選択, io build32): no source is
	// connected until the user picks input/output/app audio.
	inputSource: kind === 'fixed-mono' ? 'マイク（モノラル）' : kind === 'extra-stereo' ? '─' : kind === 'bus' ? 'センド受信' : 'ミックスバス',
	outputDest: kind === 'master' ? 'Master OUT' : 'Master',
});

export function defaultStudioTrackConfigs(): Array<EngineTrackConfig> {
	return [
		defaultTrack('fixed-mono', 'fixed-mono'),
		defaultTrack('extra-stereo', 'extra-stereo'),
		defaultTrack('bus', 'bus'),
		defaultTrack('master', 'master'),
	];
}

// Semantically corrupt saved values must never silently mute/minimize
// or crash graph construction (diff-report follow-up, real-signal
// proof evidence/diff-report.json): muted:"false" (truthy string)
// silenced the mic, faderDb:"-40" minimized it green-but-inaudible,
// pan:"left" threw on AudioParam. Only correctly-typed, in-range
// values survive load; anything else falls back to the unity default.
export function sanitizeSavedTrack(
	saved: Partial<EngineTrackConfig>,
	fallback: EngineTrackConfig,
): Partial<EngineTrackConfig> {
	const num = (v: unknown, lo: number, hi: number): number | undefined =>
		typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined;
	const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
	const out: Partial<EngineTrackConfig> = {};
	const faderDb = num(saved.faderDb, -60, 12);
	if (faderDb !== undefined) out.faderDb = faderDb;
	const pan = num(saved.pan, -50, 50);
	if (pan !== undefined) out.pan = pan;
	const panLeft = num(saved.panLeft, -50, 50);
	if (panLeft !== undefined) out.panLeft = panLeft;
	const panRight = num(saved.panRight, -50, 50);
	if (panRight !== undefined) out.panRight = panRight;
	const preamp = num(saved.inputPreampPercent, 0, 200);
	if (preamp !== undefined && fallback.kind === 'extra-stereo') out.inputPreampPercent = preamp;
	for (const key of ['muted', 'soloed', 'soloSafe', 'off', 'monitor'] as const) {
		const v = bool(saved[key]);
		if (v !== undefined) out[key] = v;
	}
	// Fixed-mono inputSource is not read back: VoiceSettings
	// inputDeviceId is the single owner (io build35).
	if (typeof saved.inputSource === 'string' && fallback.kind !== 'fixed-mono') {
		// An empty device id (pre-permission enumeration) can never
		// connect; a saved one must not orphan the track input.
		// default/communications aliases are the default mic itself
		// and dedupe removes them from the list, so normalize the
		// fixed track back to the default-mic label.
		const dev = /^device:(audioinput|audiooutput|asio):(.*)$/.exec(saved.inputSource);
		if (!dev) out.inputSource = saved.inputSource;
		// ASIO sources restore only on the extra-stereo track they belong
		// to; a stray saved ASIO source on bus/master never resurrects.
		else if (dev[1] === 'asio' && fallback.kind !== 'extra-stereo') { /* dropped */ }
		else if (dev[2] !== '') {
			out.inputSource =
				fallback.kind === 'fixed-mono' && dev[1] === 'audioinput' &&
				(dev[2] === 'default' || dev[2] === 'communications')
					? 'マイク（モノラル）'
					: saved.inputSource;
		}
	}
	if (saved.outputDest === 'Master' || saved.outputDest === 'Bus' || saved.outputDest === 'Master OUT') {
		out.outputDest = saved.outputDest;
	}
	return out;
}

// パネルと同一プロファイル(localStorage)から設定を読む。無ければ既定(unity)。
export function loadStudioTrackConfigs(): Array<EngineTrackConfig> {
	const defaults = defaultStudioTrackConfigs().map((t) => ({
		...t,
		inputPreampPercent: resolveMicPreampPercent(t.kind, t.inputPreampPercent, VoiceSettings.getInputVolume()),
		...(t.kind === 'fixed-mono'
			? {inputSource: fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId())}
			: {}),
	}));
	try {
		const parsed = loadStudioProfile() as {tracks?: unknown};
		if (!Array.isArray(parsed.tracks)) return defaults;
		return defaults.map((fallback) => {
			const saved = (parsed.tracks as Array<Partial<EngineTrackConfig>>).find(
				(t) => t && typeof t === 'object' && t.id === fallback.id,
			);
			if (!saved) return fallback;
			// Only correctly-typed, in-range current-shape values survive;
			// legacy keys and semantically corrupt values fall back.
			const savedClean = sanitizeSavedTrack(saved, fallback);
			return {
				...fallback,
				...savedClean,
				id: fallback.id,
				kind: fallback.kind,
				inputPreampPercent: resolveMicPreampPercent(fallback.kind, savedClean.inputPreampPercent, VoiceSettings.getInputVolume()),
				...(fallback.kind === 'fixed-mono'
					? {inputSource: fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId())}
					: {}),
				inserts: fallback.inserts.map((slot, i) => {
					const s = Array.isArray(saved.inserts) ? saved.inserts[i] : undefined;
					if (!s || typeof s !== 'object' || typeof s.plugin !== 'string') return slot;
					return {
						...slot,
						plugin: s.plugin,
						bypassed: typeof s.bypassed === 'boolean' ? s.bypassed : slot.bypassed,
						...(typeof s.inactive === 'boolean' ? {inactive: s.inactive} : {}),
						...(typeof s.vstPath === 'string' ? {vstPath: s.vstPath} : {}),
						...(typeof s.vstClassId === 'string' ? {vstClassId: s.vstClassId} : {}),
						...(s.vstState && typeof s.vstState === 'object' ? {vstState: s.vstState} : {}),
					};
				}),
				// Legacy sendToBusDb/sendBypassBus are read for migration
				// before the current-shape filter above drops them.
				sends: normalizeSends(saved.sends, saved as {sendToBusDb?: unknown; sendBypassBus?: unknown}),
			};
		});
	} catch {
		return defaults;
	}
}

// The mixer has no enable/disable state: audio always passes through it.


// Explicit channel pinning: implicit channelCountMode 'max' lets a hop
// silently fold to mono when only a mono source is connected. Every
// stereo-path node is pinned to 2ch; the fixed-mono pre-pan chain is
// pinned to 1ch so it is not double-upmixed before its single pan.
function pinStereo<T extends AudioNode>(node: T): T {
	node.channelCount = 2;
	node.channelCountMode = 'explicit';
	node.channelInterpretation = 'speakers';
	return node;
}

function pinMono<T extends AudioNode>(node: T): T {
	node.channelCount = 1;
	node.channelCountMode = 'explicit';
	node.channelInterpretation = 'speakers';
	return node;
}

interface TrackNodes {
	input: GainNode;
	preamp: GainNode;
	insertIn: GainNode;
	insertOut: GainNode;
	insertNodes: Array<AudioNode>;
	fader: GainNode;
	splitter: ChannelSplitterNode;
	panLeftNode: StereoPannerNode;
	panRightNode: StereoPannerNode;
	// Fixed-mono linear pan (unity at center): mono -> L/R gains -> merger.
	monoPanGainLeft: GainNode;
	monoPanGainRight: GainNode;
	monoMerger: ChannelMergerNode;
	// Safety-valve tap at insertOut (post preamp/inserts, pre fader).
	safetySplitter: ChannelSplitterNode;
	safetyAnalyser: AnalyserNode;
	safetyAnalyserRight: AnalyserNode;
	muteGain: GainNode;
	meterSplitter: ChannelSplitterNode;
	analyserLeft: AnalyserNode;
	analyserRight: AnalyserNode;
	// Per-slot send chain: tap (insertOut or muteGain) -> gain -> panner -> Bus input.
	sends: Array<{
		gain: GainNode;
		panner: StereoPannerNode;
		tap: AudioNode | null;
		destConnected: boolean;
	}>;
}

export interface VstInsertStatus {
	status: 'starting' | 'running' | 'error';
	error: string | null;
	instanceId: number | null;
	latencySamples: number;
	latencyMs: number;
	hasEditor: boolean;
}

interface VstInsertRuntime {
	signature: string;
	classId: string;
	path: string;
	node: AudioNode;
	worklet: AudioWorkletNode | null;
	instanceId: number | null;
	channels: number;
	status: VstInsertStatus['status'];
	error: string | null;
	latencySamples: number;
	hasEditor: boolean;
	bypassed: boolean;
}

// add43 crash isolation: the VST3 host runs in a separate process, so a
// hung/crashed plugin (io build36: Waves unresponsive) surfaces as one of
// these stage tags instead of taking the app down. They are host errors,
// never an authorization verdict.
function isVstHostIsolationError(message: string): boolean {
	return /stage=hostCrash|stage=hostTimeout|stage=hostRestarted/.test(message);
}

export interface SafetyValveTrackState {
	kind: EngineTrackConfig['kind'];
	muted: boolean; // latched by the safety valve (manual reset only)
}

export interface SampleRateStatus {
	ok: boolean;
	sampleRate: number;
	expected: number;
	warning: string | null;
}

// 与えられたAudioContext(土台の単一入力context)内に構築するミキサーグラフ。
// contextの所有・closeは呼び出し側(processor lease / preview lease)が担う。
export class StudioMixerGraph {
	readonly masterOut: GainNode;
	private nodes = new Map<string, TrackNodes>();
	private insertSignature = '';
	private lastConfigs: Array<EngineTrackConfig> = [];
	private vstInserts = new Map<string, VstInsertRuntime>();
	// add43: automatic-reconnect budget, keyed by slot+signature so it
	// survives the dispose/rebuild cycle. The per-runtime autoRetried flag
	// alone reset on every rebuild, which would retry a persistently
	// crashing host forever. Cleared by manual retry and by a sustained
	// run of successful process blocks (see startVstInsert).
	private vstAutoRetryUsed = new Set<string>();
	private insertMetricNodes = new Map<string, {input: AnalyserNode; output: AnalyserNode; reduction: () => number}>();
	private insertParamUpdaters = new Map<string, (param: (id: string, def: number) => number) => void>();
	private directRoute = new Map<string, 'master' | 'bus' | 'none'>();
	private vstWorkletReady: Promise<boolean> | null = null;
	private dynamicsWorkletReady: Promise<boolean> | null = null;
	private dynamicsWorklets = new Set<AudioWorkletNode>();
	private insertGeneration = 0;
	private busInput: GainNode | null = null;
	// Safety valve (io shape only): fixed/extra/Bus single track, Master
	// excluded, 0dBFS for 3s at insertOut latches mute, manual reset only.
	private safetyValves = new Map<string, SafetyValve>();
	private safetyListeners = new Set<(state: Record<string, SafetyValveTrackState>) => void>();
	private safetyTimer: ReturnType<typeof setInterval> | null = null;
	private voiceSettingsUnsubscribe: (() => void) | null = null;
	readonly sampleRateWarning: string | null;
	monitorSoloBypass = false;

	constructor(
		private readonly ctx: AudioContext,
		configs: Array<EngineTrackConfig>,
	) {
		// 48kHz guard: a non-48k context is a visible warning state,
		// never silently treated as the 48kHz Master.
		this.sampleRateWarning = sampleRateGuard(this.ctx.sampleRate).warning;
		this.masterOut = pinStereo(ctx.createGain());
		for (const cfg of configs) {
			const n: TrackNodes = {
				input: ctx.createGain(),
				preamp: ctx.createGain(),
				insertIn: ctx.createGain(),
				insertOut: ctx.createGain(),
				insertNodes: [],
				fader: ctx.createGain(),
				splitter: ctx.createChannelSplitter(2),
				panLeftNode: ctx.createStereoPanner(),
				panRightNode: ctx.createStereoPanner(),
				monoPanGainLeft: ctx.createGain(),
				monoPanGainRight: ctx.createGain(),
				monoMerger: ctx.createChannelMerger(2),
				safetySplitter: ctx.createChannelSplitter(2),
				safetyAnalyser: ctx.createAnalyser(),
				safetyAnalyserRight: ctx.createAnalyser(),
				muteGain: ctx.createGain(),
				meterSplitter: ctx.createChannelSplitter(2),
				analyserLeft: ctx.createAnalyser(),
				analyserRight: ctx.createAnalyser(),
				sends: Array.from({length: SEND_SLOT_COUNT}, () => ({
					gain: ctx.createGain(),
					panner: ctx.createStereoPanner(),
					tap: null,
					destConnected: false,
				})),
			};
			n.analyserLeft.fftSize = 2048;
			n.analyserRight.fftSize = 2048;
			n.safetyAnalyser.fftSize = 2048;
			n.safetyAnalyserRight.fftSize = 2048;
			if (cfg.kind === 'fixed-mono') {
				// 固定モノラル: パン前は明示モノラル(入口でモノラル化)。
				// パン後はmuteGain以降を明示ステレオとしLR同レベルで送る。
				pinMono(n.input);
				pinMono(n.preamp);
				pinMono(n.insertIn);
				pinMono(n.insertOut);
				pinMono(n.fader);
			} else {
				// ステレオ経路は全ホップ明示2ch(暗黙モノラル化禁止)。
				pinStereo(n.input);
				pinStereo(n.preamp);
				pinStereo(n.insertIn);
				pinStereo(n.insertOut);
				pinStereo(n.fader);
			}
			pinStereo(n.muteGain);
			for (const send of n.sends) {
				pinStereo(send.gain);
				pinStereo(send.panner);
			}
			// 画面の順序そのまま。Bus/Masterにプリアンプはない
			// (ノード自体を経路から外す。保存項目も持たない)。
			if (cfg.kind === 'bus' || cfg.kind === 'master') {
				n.input.connect(n.insertIn);
			} else {
				n.input.connect(n.preamp).connect(n.insertIn);
			}
			n.insertOut.connect(n.fader).connect(n.splitter);
			// Safety-valve measurement tap: insertOut itself
			// (post preamp/inserts, pre fader), L/R measured separately.
			if (cfg.kind !== 'master') {
				n.insertOut.connect(n.safetySplitter);
				n.safetySplitter.connect(n.safetyAnalyser, 0);
				n.safetySplitter.connect(n.safetyAnalyserRight, 1);
			}
			if (cfg.kind === 'fixed-mono') {
				// Linear pan, unity at center: mono ch0 -> L/R gains ->
				// merger. StereoPanner equal-power (-3dB center) is not
				// used on this strip.
				pinMono(n.monoPanGainLeft);
				pinMono(n.monoPanGainRight);
				// monoMerger is NOT pinned: a ChannelMergerNode's
				// channelCount is fixed at 1 by spec (assigning it
				// throws InvalidStateError); its output is 2ch by
				// construction (createChannelMerger(2)) and feeds the
				// explicit-stereo muteGain below.
				n.splitter.connect(n.monoPanGainLeft, 0);
				n.splitter.connect(n.monoPanGainRight, 0);
				n.monoPanGainLeft.connect(n.monoMerger, 0, 0);
				n.monoPanGainRight.connect(n.monoMerger, 0, 1);
				n.monoMerger.connect(n.muteGain);
			} else {
				n.splitter.connect(n.panLeftNode, 0);
				n.splitter.connect(n.panRightNode, 1);
				n.panLeftNode.connect(n.muteGain);
				n.panRightNode.connect(n.muteGain);
			}
			// Stereo meter tap: L/R measured separately, never folded to mono.
			n.muteGain.connect(n.meterSplitter);
			n.meterSplitter.connect(n.analyserLeft, 0);
			n.meterSplitter.connect(n.analyserRight, 1);
			for (const send of n.sends) send.gain.connect(send.panner);
			this.nodes.set(cfg.id, n);
		}
		const bus = this.nodes.get('bus');
		const master = this.nodes.get('master');
		if (!bus || !master) throw new Error('bus/master track missing');
		this.busInput = bus.input;
		// 直接経路: 各トラック -> Master入力。Master -> Master OUT。
		// センド配線(tap -> gain -> panner -> Bus入力)はapplyConfigsが
		// スロット毎に張り替える。
		for (const cfg of configs) {
			const n = this.nodes.get(cfg.id)!;
			if (cfg.kind !== 'master') { n.muteGain.connect(master.input); this.directRoute.set(cfg.id, 'master'); } // direct unity route, no per-track Master gain
		}
		master.muteGain.connect(this.masterOut);
		this.lastConfigs = configs;
		// Safety valves: one per fixed/extra/Bus track, never Master.
		// The latch survives restart (restored from the profile); only a
		// manual reset releases it.
		const latched = (loadStudioProfile() as {safetyValveMuted?: Record<string, boolean>}).safetyValveMuted ?? {};
		for (const cfg of configs) {
			if (cfg.kind === 'master') continue;
			const valve = new SafetyValve(cfg.kind === 'extra-stereo' ? 'additional-stereo' : cfg.kind);
			if (latched[cfg.id] === true) valve.muted = true;
			this.safetyValves.set(cfg.id, valve);
		}
		this.rebuildInserts(configs);
		this.applyConfigs(configs);
		// Measure insertOut peaks continuously; 0dBFS sustained 3s
		// latches that single track's mute.
		this.safetyTimer = setInterval(() => this.pollSafetyValves(), 100);
		// Input volume is owned by VoiceSettings and subscribed here at
		// the engine layer, so the fixed-mono preamp follows it whether
		// or not the mixer panel is mounted.
		this.voiceSettingsUnsubscribe = VoiceSettings.subscribe(() => {
			const n = this.nodes.get('fixed-mono');
			if (n) n.preamp.gain.value = Math.min(200, Math.max(0, VoiceSettings.getInputVolume())) / 100;
		});
	}

	sampleRateStatus(): SampleRateStatus {
		return sampleRateGuard(this.ctx.sampleRate);
	}

	safetyValveState(): Record<string, SafetyValveTrackState> {
		const state: Record<string, SafetyValveTrackState> = {};
		for (const cfg of this.lastConfigs) {
			const valve = this.safetyValves.get(cfg.id);
			if (valve) state[cfg.id] = {kind: cfg.kind, muted: valve.muted};
		}
		return state;
	}

	subscribeSafetyValve(
		listener: (state: Record<string, SafetyValveTrackState>) => void,
	): () => void {
		this.safetyListeners.add(listener);
		return () => this.safetyListeners.delete(listener);
	}

	// Manual release only (no level-drop or restart release).
	manualResetSafetyValve(trackId: string): void {
		const valve = this.safetyValves.get(trackId);
		if (!valve || !valve.muted) return;
		valve.manualReset();
		this.persistSafetyValve(trackId, false);
		this.applyConfigs(this.lastConfigs);
		this.notifySafetyValve();
	}

	private persistSafetyValve(trackId: string, muted: boolean): void {
		updateStudioProfile((profile) => {
			const map = (profile.safetyValveMuted ?? {}) as Record<string, boolean>;
			if (muted) map[trackId] = true;
			else delete map[trackId];
			profile.safetyValveMuted = map;
		});
	}

	private notifySafetyValve(): void {
		const state = this.safetyValveState();
		for (const listener of this.safetyListeners) listener(state);
	}

	private pollSafetyValves(): void {
		const now = performance.now();
		for (const cfg of this.lastConfigs) {
			const valve = this.safetyValves.get(cfg.id);
			const n = this.nodes.get(cfg.id);
			if (!valve || !n || valve.muted) continue;
			const left = new Float32Array(n.safetyAnalyser.fftSize);
			const right = new Float32Array(n.safetyAnalyserRight.fftSize);
			n.safetyAnalyser.getFloatTimeDomainData(left);
			n.safetyAnalyserRight.getFloatTimeDomainData(right);
			const peakDb = Math.max(channelPeakDbfs(left), channelPeakDbfs(right));
			if (valve.update({peakDbfs: peakDb, atMs: now}).muted) {
				this.persistSafetyValve(cfg.id, true);
				this.applyConfigs(this.lastConfigs);
				this.notifySafetyValve();
			}
		}
	}

	get context(): AudioContext {
		return this.ctx;
	}

	inputNode(trackId: string): GainNode {
		const n = this.nodes.get(trackId);
		if (!n) throw new Error(`unknown studio track: ${trackId}`);
		return n.input;
	}

	// Plugin editor values live in the single studio profile
	// (pluginParams["<track>.<slot>.<plugin>.<param>"]). They must reach
	// the DSP nodes; saving them without wiring made every knob inaudible.
	private pluginParams(): Record<string, number> {
		const parsed = loadStudioProfile() as {pluginParams?: Record<string, unknown>};
		const out: Record<string, number> = {};
		for (const [k, v] of Object.entries(parsed.pluginParams ?? {})) {
			// Non-finite / non-numeric saved params must not NaN the DSP.
			if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
		}
		return out;
	}

	refreshPluginParams(): void {
		// Param edits update DSP nodes in place; rebuilding inserts on
		// every slider tick caused dropouts and VST worklet swaps.
		const params = this.pluginParams();
		for (const cfg of this.lastConfigs) {
			cfg.inserts.forEach((slot, slotIndex) => {
				const updater = this.insertParamUpdaters.get(`${cfg.id}.${slotIndex}`);
				if (updater) {
					updater((id, def) => params[`${cfg.id}.${slotIndex}.${slot.plugin}.${id}`] ?? def);
				}
			});
		}
		this.insertSignature = JSON.stringify([this.lastConfigs.map((c) => c.inserts), params]);
	}

	private rebuildInserts(configs: Array<EngineTrackConfig>): void {
		this.lastConfigs = configs;
		this.insertGeneration++;
		for (const worklet of this.dynamicsWorklets) {
			worklet.port.postMessage({type: 'dispose'});
			worklet.disconnect();
		}
		this.dynamicsWorklets.clear();
		const params = this.pluginParams();
		this.insertMetricNodes.clear();
		this.insertParamUpdaters.clear();
		for (const cfg of configs) {
			const n = this.nodes.get(cfg.id);
			if (!n) continue;
			n.insertIn.disconnect();
			for (const node of n.insertNodes) node.disconnect();
			n.insertNodes = [];
			let prev: AudioNode = n.insertIn;
			for (const [slotIndex, slot] of cfg.inserts.entries()) {
				if (cfg.off || slot.plugin === 'なし' || slot.inactive) continue;
				let built: {input: AudioNode; output: AudioNode; reduction?: () => number} | null = null;
				if (slot.plugin.startsWith('VST3')) {
					const vstNode = this.vstInsertNode(cfg, slotIndex, slot);
					if (!vstNode) continue;
					built = {input: vstNode, output: vstNode};
				} else {
					if (slot.bypassed) continue;
					built = this.makePlugin(
						slot.plugin,
						(id, def) => params[`${cfg.id}.${slotIndex}.${slot.plugin}.${id}`] ?? def,
						cfg.kind === 'fixed-mono' ? 1 : 2,
					);
					if (!built) continue;
					if (built.update) this.insertParamUpdaters.set(`${cfg.id}.${slotIndex}`, built.update);
				}
				if (cfg.kind === 'fixed-mono') {
					pinMono(built.input);
					pinMono(built.output);
				} else {
					pinStereo(built.input);
					pinStereo(built.output);
				}
				// EQ III / Dyn III dynamic display taps: input/output analysers
				// around every insert (30FPS UI reads insertMetrics()).
				const inAnalyser = this.ctx.createAnalyser();
				const outAnalyser = this.ctx.createAnalyser();
				inAnalyser.fftSize = 2048;
				outAnalyser.fftSize = 2048;
				prev.connect(inAnalyser);
				inAnalyser.connect(built.input);
				built.output.connect(outAnalyser);
				prev = outAnalyser;
				n.insertNodes.push(inAnalyser, built.input, built.output, outAnalyser);
				this.insertMetricNodes.set(`${cfg.id}.${slotIndex}`, {
					input: inAnalyser,
					output: outAnalyser,
					reduction: built.reduction ?? (() => 0),
				});
			}
			prev.connect(n.insertOut);
		}
		this.pruneVstInserts(configs);
		this.insertSignature = JSON.stringify([configs.map((c) => c.inserts), params]);
	}

	// Live insert metrics for the 30FPS plugin editors: input/output peak
	// dBFS and gain reduction (dB, <= 0) measured at the actual DSP nodes.
	insertMetrics(trackId: string, slotIndex: number): {inputDb: number; outputDb: number; reductionDb: number} {
		const metric = this.insertMetricNodes.get(`${trackId}.${slotIndex}`);
		if (!metric) return {inputDb: -Infinity, outputDb: -Infinity, reductionDb: 0};
		const read = (analyser: AnalyserNode): number => {
			const data = new Float32Array(analyser.fftSize);
			analyser.getFloatTimeDomainData(data);
			return channelPeakDbfs(data);
		};
		return {inputDb: read(metric.input), outputDb: read(metric.output), reductionDb: metric.reduction()};
	}

	// VST3 insert runtime: an AudioWorklet bridge node ships 1024-frame
	// blocks to the native host (main process) and plays processed blocks
	// back. The instance is created by class ID; bypass keeps the instance
	// alive, inactive/removal disposes it after saving state to the profile
	// slot shape the panel persists.
	private vstInsertNode(
		cfg: EngineTrackConfig,
		slotIndex: number,
		slot: EngineTrackConfig['inserts'][number],
	): AudioNode | null {
		const key = `${cfg.id}.${slotIndex}`;
		const signature = `${slot.vstPath ?? ''}|${slot.vstClassId ?? ''}|${cfg.kind === 'fixed-mono' ? 1 : 2}`;
		let runtime = this.vstInserts.get(key);
		if (runtime && runtime.signature !== signature) {
			this.disposeVstInsert(key, runtime);
			runtime = undefined;
		}
		if (!runtime) {
			const channels = cfg.kind === 'fixed-mono' ? 1 : 2;
			const gain = this.ctx.createGain();
			runtime = {
				signature,
				classId: slot.vstClassId ?? '',
				path: slot.vstPath ?? '',
				node: gain,
				worklet: null,
				instanceId: null,
				channels,
				status: slot.vstPath && slot.vstClassId ? 'starting' : 'error',
				error: slot.vstPath && slot.vstClassId ? null : 'プラグインを選び直してください（クラスID未保存）',
				latencySamples: 0,
				hasEditor: false,
				bypassed: slot.bypassed,
			};
			this.vstInserts.set(key, runtime);
			if (runtime.status === 'starting') void this.startVstInsert(key, runtime, slot);
		}
		runtime.bypassed = slot.bypassed;
		runtime.worklet?.port.postMessage({type: 'bypass', value: slot.bypassed});
		return runtime.node;
	}

	private async startVstInsert(
		key: string,
		runtime: VstInsertRuntime,
		slot: EngineTrackConfig['inserts'][number],
	): Promise<void> {
		const api = getElectronAPI();
		if (!api?.vstInstantiate || !api.vstProcess) {
			runtime.status = 'error';
			runtime.error = 'デスクトップ版でのみVST3を使えます';
			return;
		}
		try {
			if (!this.vstWorkletReady) {
				this.vstWorkletReady = this.ctx.audioWorklet
					.addModule(new URL('./vst3Insert.worklet.js', import.meta.url).href)
					.then(() => true)
					.catch(() => {
						// Do not cache a failed bridge load forever: the
						// next retry/rebuild must attempt addModule again
						// instead of every VST slot erroring permanently.
						this.vstWorkletReady = null;
						return false;
					});
			}
			if (!(await this.vstWorkletReady)) throw new Error('VST用オーディオブリッジを読み込めません');
			const info = await api.vstInstantiate({
				path: slot.vstPath!,
				classId: slot.vstClassId!,
				channels: runtime.channels,
				sampleRate: this.ctx.sampleRate,
				// Omit absent state instead of sending null: the native
				// host's Option<String> fields reject JS null (String
				// conversion failure), which made every first insert
				// fail as a host connection error before any plugin
				// code ran. Saved state strings pass through unchanged.
				componentState: slot.vstState?.componentState ?? undefined,
				controllerState: slot.vstState?.controllerState ?? undefined,
			});
			if (this.vstInserts.get(key) !== runtime) {
				void api.vstDispose?.({instanceId: info.instanceId});
				return;
			}
			runtime.instanceId = info.instanceId;
			runtime.latencySamples = info.latencySamples;
			runtime.hasEditor = info.hasEditor;
			const worklet = new AudioWorkletNode(this.ctx, 'studio-vst3-insert', {
				numberOfInputs: 1,
				numberOfOutputs: 1,
				outputChannelCount: [runtime.channels],
				processorOptions: {channels: runtime.channels},
			});
			let blocksSinceRestartPoll = 0;
			let successfulProcessBlocks = 0;
			worklet.port.onmessage = (event: MessageEvent) => {
				const data = event.data as {type: string; seq?: number; channels: number; buffer: ArrayBuffer};
				if (data.type !== 'block') return;
				const seq = data.seq ?? 0;
				// restartComponent(kReloadComponent|kIoChanged): the plugin
				// asks to be re-instantiated, e.g. after authorization
				// completes in its editor. Poll on the block path (popup may
				// be closed) and retry: dispose saves state first, rebuild
				// re-instantiates, so the authorized state takes effect
				// without reassigning the slot by hand.
				if (runtime.instanceId !== null && ++blocksSinceRestartPoll >= 128) {
					blocksSinceRestartPoll = 0;
					const instanceId = runtime.instanceId;
					void api
						.vstRestartFlags?.({instanceId})
						.then((flags) => {
							const RESTART_RELOAD_MASK = 0b11;
							// add43 private bit: IComponentHandler2.requestOpenEditor
							// (the plugin asks the host to open its editor, e.g. for
							// authorization). Not a VST3 RestartFlags value; the
							// native host sets 1 << 16 and the renderer opens the
							// editor through the existing vstOpenEditor path.
							const REQUEST_OPEN_EDITOR_BIT = 1 << 16;
							if (this.vstInserts.get(key) !== runtime) return;
							if ((flags & RESTART_RELOAD_MASK) !== 0) {
								// Reload wins: the instance is about to be disposed,
								// so opening its editor would race the rebuild.
								this.retryVstInsert(key.split('.')[0], Number(key.split('.')[1]));
								return;
							}
							if ((flags & REQUEST_OPEN_EDITOR_BIT) !== 0) {
								void this.openVstEditorOnRequest(runtime, slot.plugin);
							}
						})
						.catch((error: unknown) => {
							const message = error instanceof Error ? error.message : String(error);
							if (isVstHostIsolationError(message) && this.vstInserts.get(key) === runtime) {
								// Host process died/timed out: surface it and bypass
								// instead of polling a dead instance silently.
								runtime.status = 'error';
								runtime.error = message;
								worklet.port.postMessage({type: 'bypass', value: true});
								this.scheduleVstAutoRetry(key, runtime);
								return;
							}
							/* older host without restartFlags: manual retry remains */
						});
				}
				if (runtime.instanceId === null || runtime.status === 'error') {
					worklet.port.postMessage({type: 'processed', seq, buffer: data.buffer}, [data.buffer]);
					return;
				}
				api
					.vstProcess!({instanceId: runtime.instanceId, channels: data.channels, buffer: data.buffer})
					.then((processed) => {
						// Length guard: a short/long host buffer must never reach
						// the worklet as NaN samples; substitute silence instead.
						const expected = 1024 * data.channels * 4;
						const buffer = processed.byteLength === expected ? processed : new ArrayBuffer(expected);
						worklet.port.postMessage({type: 'processed', seq, buffer}, [buffer]);
						// A sustained run earns back the one automatic reconnect:
						// an immediate crash loop never reaches this count, so
						// the retry stays bounded (add43).
						if (++successfulProcessBlocks === 512) {
							this.vstAutoRetryUsed.delete(`${key}|${runtime.signature}`);
						}
					})
					.catch((error: unknown) => {
						runtime.status = 'error';
						runtime.error = error instanceof Error ? error.message : String(error);
						worklet.port.postMessage({type: 'bypass', value: true});
						// Host isolation failure mid-stream (stage=hostCrash /
						// hostTimeout / hostRestarted): audio already bypasses
						// above; spend the single automatic reconnect on it.
						if (isVstHostIsolationError(runtime.error)) {
							this.scheduleVstAutoRetry(key, runtime);
						}
					});
			};
			runtime.worklet = worklet;
			worklet.onprocessorerror = () => {
				// A crashed processor outputs silence forever; swap back
				// to a unity placeholder so the strip keeps passing audio
				// and surface the error instead of silent failure.
				runtime.status = 'error';
				runtime.error = 'VST用オーディオブリッジが停止しました';
				runtime.worklet = null;
				runtime.node = this.ctx.createGain();
				worklet.disconnect();
				this.rebuildInserts(this.lastConfigs);
			};
			worklet.port.postMessage({type: 'bypass', value: runtime.bypassed});
			// Swap the placeholder gain for the worklet in the live chain.
			const placeholder = runtime.node;
			runtime.node = worklet;
			this.rebuildInserts(this.lastConfigs);
			placeholder.disconnect();
			runtime.status = 'running';
		} catch (error) {
			runtime.status = 'error';
			runtime.error = `ホスト接続エラー: ${error instanceof Error ? error.message : String(error)}`;
			// One automatic reconnect: a transient host/IPC failure
			// (including a host-isolation stage=hostCrash/hostTimeout/
			// hostRestarted during instantiate) otherwise stayed as a
			// permanent connection error until manual retry.
			this.scheduleVstAutoRetry(key, runtime);
		}
	}

	// add43: the single automatic reconnect, shared by instantiate
	// failure, process-path host isolation errors and restart-flags
	// host isolation errors. Bounded twice: the per-runtime autoRetried
	// flag stops duplicate scheduling for one runtime, and the
	// slot+signature budget (vstAutoRetryUsed) survives the
	// dispose/rebuild cycle so a host that crashes on every start is
	// retried once, not forever. Manual retryVstInsert and a sustained
	// successful run replenish the budget.
	private scheduleVstAutoRetry(key: string, runtime: VstInsertRuntime): void {
		const rt = runtime as VstInsertRuntime & {autoRetried?: boolean};
		if (rt.autoRetried) return;
		const budgetKey = `${key}|${runtime.signature}`;
		if (this.vstAutoRetryUsed.has(budgetKey)) return;
		rt.autoRetried = true;
		this.vstAutoRetryUsed.add(budgetKey);
		window.setTimeout(() => {
			if (this.vstInserts.get(key) === runtime && runtime.status === 'error') {
				this.disposeVstInsert(key, runtime);
				this.rebuildInserts(this.lastConfigs);
			}
		}, 2000);
	}

	// add43: IComponentHandler2.requestOpenEditor arrived via the
	// restart-flags private bit (1 << 16). Open through the same
	// vstOpenEditor path as the panel button. A failure is recorded on
	// runtime.error only: the audio path keeps running, because an
	// editor that will not open must not bypass a working plugin.
	private async openVstEditorOnRequest(runtime: VstInsertRuntime, pluginName: string): Promise<void> {
		if (runtime.instanceId === null || !runtime.hasEditor) {
			runtime.error = 'プラグインがエディタ表示を求めましたが、開けるエディタがありません';
			return;
		}
		const api = getElectronAPI();
		if (!api?.vstOpenEditor) {
			runtime.error = 'デスクトップ版でのみVST3エディタを開けます';
			return;
		}
		try {
			const opened = await api.vstOpenEditor({
				instanceId: runtime.instanceId,
				title: pluginName.replace(/^VST3:?/, '') || 'VST3',
			});
			if (!opened) runtime.error = 'プラグインエディタを開けませんでした';
			else if (runtime.status !== 'error') runtime.error = null;
		} catch (error) {
			runtime.error = error instanceof Error ? error.message : String(error);
		}
	}

	private pruneVstInserts(configs: Array<EngineTrackConfig>): void {
		const wanted = new Set<string>();
		for (const cfg of configs) {
			cfg.inserts.forEach((slot, slotIndex) => {
				if (!cfg.off && !slot.inactive && slot.plugin.startsWith('VST3')) {
					wanted.add(`${cfg.id}.${slotIndex}`);
				}
			});
		}
		for (const [key, runtime] of [...this.vstInserts]) {
			if (!wanted.has(key)) this.disposeVstInsert(key, runtime);
		}
	}

	private disposeVstInsert(key: string, runtime: VstInsertRuntime): void {
		this.vstInserts.delete(key);
		runtime.worklet?.port.postMessage({type: 'dispose'});
		const api = getElectronAPI();
		if (runtime.instanceId !== null && api?.vstDispose) {
			const instanceId = runtime.instanceId;
			// Persist plugin state into the profile slot before disposing so
			// reassigning/relaunching restores the same sound. The classId
			// must still match: after a slot swap the old state must never
			// land on the new plugin (state race guard).
			void (async () => {
				try {
					const state = await api.vstGetState?.({instanceId});
					if (state && (state.componentState || state.controllerState)) {
						const [trackId, slotText] = key.split('.');
						updateStudioProfile((profile) => {
							const tracks = profile.tracks as Array<{id: string; inserts?: Array<Record<string, unknown>>}> | undefined;
							const track = tracks?.find((t) => t.id === trackId);
							const slot = track?.inserts?.[Number(slotText)];
							if (
								slot &&
								typeof slot.plugin === 'string' &&
								slot.plugin.startsWith('VST3') &&
								slot.vstClassId === runtime.classId &&
								slot.vstPath === runtime.path
							) {
								slot.vstState = state;
							}
						});
					}
				} catch {
					// State save is best-effort; disposal still proceeds.
				}
				void api.vstDispose?.({instanceId});
			})();
		}
	}

	// Authorization recovery: drop the failed runtime and rebuild so the
	// plugin is instantiated again (vendor popup can appear) without
	// reassigning the slot.
	retryVstInsert(trackId: string, slotIndex: number, clearState = false): void {
		const key = `${trackId}.${slotIndex}`;
		const runtime = this.vstInserts.get(key);
		// Explicit retry (panel button or plugin restartComponent reload)
		// replenishes the one automatic reconnect for this slot (add43).
		for (const budgetKey of [...this.vstAutoRetryUsed]) {
			if (budgetKey.startsWith(`${key}|`)) this.vstAutoRetryUsed.delete(budgetKey);
		}
		if (clearState) {
			// Explicit retry starts without saved state: restoring an
			// unauthorized state looped authorization failure.
			updateStudioProfile((profile) => {
				const tracks = profile.tracks as Array<{id: string; inserts?: Array<Record<string, unknown>>}> | undefined;
				const slot = tracks?.find((t) => t.id === trackId)?.inserts?.[slotIndex];
				if (slot) delete slot.vstState;
			});
			for (const cfg of this.lastConfigs) if (cfg.id === trackId && cfg.inserts[slotIndex]) delete cfg.inserts[slotIndex].vstState;
		}
		if (runtime) this.disposeVstInsert(key, runtime);
		this.rebuildInserts(this.lastConfigs);
	}

	vstInsertStatus(trackId: string, slotIndex: number): VstInsertStatus | null {
		const runtime = this.vstInserts.get(`${trackId}.${slotIndex}`);
		if (!runtime) return null;
		return {
			status: runtime.status,
			error: runtime.error,
			instanceId: runtime.instanceId,
			latencySamples: runtime.latencySamples,
			// 1024-frame bridge block at 48kHz plus plugin-reported latency.
			latencyMs: ((1024 + runtime.latencySamples) / this.ctx.sampleRate) * 1000,
			hasEditor: runtime.hasEditor,
		};
	}

	// iGATE/iLIMIT run the true envelope DSP in dynamics.worklet.js
	// (identical math to core.mjs createGateProcessor/
	// createLimiterProcessor). Until the module loads the insert passes
	// through the placeholder wire; then the worklet is spliced in.
	// A failed module load keeps the passthrough rather than silencing
	// the strip, and is recorded on dynamicsWorkletError.
	dynamicsWorkletError: string | null = null;

	private makeDynamics(
		processorName: 'studio-gate' | 'studio-limiter',
		channels: number,
		initialParams: Record<string, number>,
	): {
		input: GainNode;
		output: GainNode;
		reduction: () => number;
		setParams: (params: Record<string, number>) => void;
	} {
		const ctx = this.ctx;
		const input = ctx.createGain();
		const output = ctx.createGain();
		input.connect(output);
		let grDb = 0;
		let params = initialParams;
		let worklet: AudioWorkletNode | null = null;
		const generation = this.insertGeneration;
		if (!this.dynamicsWorkletReady) {
			this.dynamicsWorkletReady = ctx.audioWorklet
				.addModule(new URL('./dynamics.worklet.js', import.meta.url).href)
				.then(() => {
					this.dynamicsWorkletError = null;
					return true;
				})
				.catch((e: unknown) => {
					this.dynamicsWorkletError = e instanceof Error ? e.message : String(e);
					// Never cache a failed load for the graph lifetime:
					// the next insert rebuild retries addModule instead
					// of leaving iGATE/iLIMIT as a silent passthrough.
					this.dynamicsWorkletReady = null;
					return false;
				});
		}
		void this.dynamicsWorkletReady.then((ready) => {
			if (!ready || generation !== this.insertGeneration) return;
			try {
				worklet = new AudioWorkletNode(ctx, processorName, {
					numberOfInputs: 1,
					numberOfOutputs: 1,
					outputChannelCount: [channels],
					processorOptions: {channels},
				});
				worklet.port.onmessage = (event: MessageEvent) => {
					const data = event.data as {type: string; grDb?: number};
					if (data.type === 'gr' && typeof data.grDb === 'number') grDb = data.grDb;
				};
				worklet.port.postMessage({type: 'params', params});
				worklet.onprocessorerror = () => {
					// Crashed processor = permanent silence; restore the
					// unity passthrough and record the failure.
					try { worklet?.disconnect(); } catch { /* already gone */ }
					try { input.disconnect(output); } catch { /* not connected */ }
					input.connect(output);
					this.dynamicsWorkletError = 'dynamics processor crashed';
					this.dynamicsWorkletReady = null;
					worklet = null;
				};
				this.dynamicsWorklets.add(worklet);
				input.disconnect(output);
				input.connect(worklet);
				worklet.connect(output);
			} catch (e: unknown) {
				// Processor construction/splice failed (module not
				// registered): restore the unity passthrough wire so a
				// failed splice can never silence the strip, record the
				// error, and allow a retry on the next rebuild.
				try { worklet?.disconnect(); } catch { /* partial splice */ }
				try { input.disconnect(output); } catch { /* not connected */ }
				input.connect(output);
				this.dynamicsWorkletError = e instanceof Error ? e.message : String(e);
				this.dynamicsWorkletReady = null;
				worklet = null;
			}
		});
		return {
			input,
			output,
			reduction: () => grDb,
			setParams: (next) => {
				params = next;
				worklet?.port.postMessage({type: 'params', params});
			},
		};
	}

	private makePlugin(
		plugin: string,
		param: (id: string, def: number) => number = (_id, def) => def,
		channels = 2,
	): {input: AudioNode; output: AudioNode; reduction?: () => number; update?: (param: (id: string, def: number) => number) => void} | null {
		const ctx = this.ctx;
		switch (plugin) {
			case 'iEQ': {
				// EQ III reference: input gain/polarity -> 3 bands (type, on/off,
				// freq, gain, Q) -> output gain. Filters always exist so param
				// edits update in place without rebuilding the insert chain.
				const input = ctx.createGain();
				const output = ctx.createGain();
				const filters = [ctx.createBiquadFilter(), ctx.createBiquadFilter(), ctx.createBiquadFilter()];
				let prev: AudioNode = input;
				for (const filter of filters) { prev.connect(filter); prev = filter; }
				prev.connect(output);
				const apply = (param: (id: string, def: number) => number) => {
					input.gain.value = dbToGain(param('inputGain', 0)) * (param('polarity', 0) >= 1 ? -1 : 1);
					output.gain.value = dbToGain(param('outputGain', 0));
					const bandOn = [param('s1on', 1), param('s2on', 1), param('s3on', 1)];
					const bandType = [param('s1type', 0), param('s2type', 1), param('s3type', 2)];
					const bandQ = [param('s1q', 1), param('s2q', 1), param('s3q', 1)];
					const bandFreq = [param('s1freq', 100), param('s2freq', 1000), param('s3freq', 8000)];
					const bandGain = [param('s1gain', 0), param('s2gain', 0), param('s3gain', 0)];
					filters.forEach((filter, i) => {
						const typeValue = Math.round(bandType[i]);
						if (bandOn[i] < 1) {
							filter.type = 'peaking';
							filter.gain.value = 0;
						} else {
							filter.type = typeValue === 0 ? 'highpass' : typeValue === 2 ? 'lowpass' : 'peaking';
							filter.gain.value = filter.type === 'peaking' ? bandGain[i] : 0;
						}
						filter.frequency.value = Math.min(20000, Math.max(20, bandFreq[i]));
						filter.Q.value = Math.min(18, Math.max(0.1, bandQ[i]));
					});
				};
				apply(param);
				return {input, output, update: apply};
			}
			case 'iGATE': {
				// True gate (worklet envelope): range -100 sentinel = -∞ =
				// gain 0, GR reads -∞. No compressor, no parallel floor.
				const dyn = this.makeDynamics('studio-gate', channels, {});
				const apply = (param: (id: string, def: number) => number) => {
					dyn.input.gain.value = dbToGain(param('inputGain', 0)) * (param('polarity', 0) >= 1 ? -1 : 1);
					dyn.setParams({
						thresholdDb: param('threshold', -40),
						rangeDb: param('range', -100),
						kneeDb: Math.min(40, Math.max(0, param('knee', 0))),
						attackMs: Math.max(0.01, param('attack', 10)),
						releaseMs: Math.max(0.01, param('release', 200)),
					});
					dyn.output.gain.value = dbToGain(param('outputGain', 0));
				};
				apply(param);
				return {input: dyn.input, output: dyn.output, reduction: dyn.reduction, update: apply};
			}
			case 'iCOMP': {
				const input = ctx.createGain();
				const comp = ctx.createDynamicsCompressor();
				const makeup = ctx.createGain();
				const output = ctx.createGain();
				input.connect(comp); comp.connect(makeup); makeup.connect(output);
				const apply = (param: (id: string, def: number) => number) => {
					input.gain.value = dbToGain(param('inputGain', 0)) * (param('polarity', 0) >= 1 ? -1 : 1);
					comp.threshold.value = param('threshold', -18);
					comp.ratio.value = Math.min(20, Math.max(1, param('ratio', 3)));
					comp.knee.value = Math.min(40, Math.max(0, param('knee', 18)));
					// DSP clamps: attack/release never below 1ms, whatever
					// value arrives from UI or a saved profile.
					comp.attack.value = Math.max(1, param('attack', 10)) / 1000;
					comp.release.value = Math.max(1, param('release', 200)) / 1000;
					makeup.gain.value = dbToGain(param('makeup', 0));
					output.gain.value = dbToGain(param('outputGain', 0));
				};
				apply(param);
				return {input, output, reduction: () => comp.reduction, update: apply};
			}
			case 'iLIMIT': {
				// True limiter (worklet): gain -∞..+48dB, ceiling held
				// even during attack, attack >= 0.01ms / release >= 1ms
				// DSP clamps (also enforced inside the worklet).
				const dyn = this.makeDynamics('studio-limiter', channels, {});
				const apply = (param: (id: string, def: number) => number) => {
					dyn.input.gain.value = dbToGain(param('inputGain', 0)) * (param('polarity', 0) >= 1 ? -1 : 1);
					dyn.setParams({
						gainDb: Math.min(48, param('gain', 0)),
						ceilingDb: Math.min(0, param('ceiling', -1)),
						kneeDb: Math.min(40, Math.max(0, param('knee', 0))),
						attackMs: Math.max(0.01, param('attack', 1)),
						releaseMs: Math.max(1, param('release', 100)),
					});
					dyn.output.gain.value = dbToGain(param('outputGain', 0));
				};
				apply(param);
				return {input: dyn.input, output: dyn.output, reduction: dyn.reduction, update: apply};
			}
			default:
				return null;
		}
	}

	applyConfigs(configs: Array<EngineTrackConfig>): void {
		// Always track the latest configs: safety-valve latch/reset
		// reapplies lastConfigs, and a stale copy would roll the live
		// PCM back to old fader/mute values while the panel shows new.
		this.lastConfigs = configs;
		if (JSON.stringify([configs.map((c) => c.inserts), this.pluginParams()]) !== this.insertSignature) {
			this.rebuildInserts(configs);
		}
		for (const cfg of configs) {
			const n = this.nodes.get(cfg.id);
			if (!n) continue;
			// Bus/Master preamp node is out of the chain; keep its gain at
			// unity so no saved/config value can ever act as a preamp.
			n.preamp.gain.value =
				cfg.kind === 'bus' || cfg.kind === 'master'
					? 1
					: Math.min(200, Math.max(0, cfg.kind === 'fixed-mono' ? VoiceSettings.getInputVolume() : cfg.inputPreampPercent)) / 100;
			n.fader.gain.value = dbToGain(Number.isFinite(cfg.faderDb) ? cfg.faderDb : 0);
			const dual = cfg.kind === 'extra-stereo' || cfg.kind === 'bus' || cfg.kind === 'master';
			n.panLeftNode.pan.value = Math.min(1, Math.max(-1, (dual ? (cfg.panLeft ?? -50) : cfg.pan) / 50));
			n.panRightNode.pan.value = Math.min(1, Math.max(-1, (dual ? (cfg.panRight ?? 50) : cfg.pan) / 50));
			if (cfg.kind === 'fixed-mono') {
				const gains = linearPanGains(cfg.pan);
				n.monoPanGainLeft.gain.value = gains.left;
				n.monoPanGainRight.gain.value = gains.right;
			}
			// Safety-valve latch mutes the single track regardless of
			// mute/solo state until manually reset.
			n.muteGain.gain.value =
				effectiveAudible(configs, cfg, this.monitorSoloBypass) && this.safetyValves.get(cfg.id)?.muted !== true ? 1 : 0;
			// OUT selector routing: Bus means Bus input only (no simultaneous
			// Master feed / double send); Master means Master input only.
			if (cfg.kind !== 'master') {
				const desiredRoute: 'master' | 'bus' = cfg.outputDest === 'Bus' && cfg.kind !== 'bus' ? 'bus' : 'master';
				const masterNode = this.nodes.get('master');
				if (this.directRoute.get(cfg.id) !== desiredRoute && masterNode && this.busInput) {
					try { n.muteGain.disconnect(masterNode.input); } catch { /* not connected */ }
					try { n.muteGain.disconnect(this.busInput); } catch { /* not connected */ }
					n.muteGain.connect(desiredRoute === 'bus' ? this.busInput : masterNode.input);
					this.directRoute.set(cfg.id, desiredRoute);
				}
			}
			// Send bank A-E: rewire each slot's tap and Bus connection to
			// match its assignment. Pre-fader taps insertOut (before fader,
			// pan and mute); post-fader taps muteGain (after
			// all of them). No Send disconnects both ends.
			const sends = normalizeSends(cfg.sends);
			sends.forEach((slot, i) => {
				const node = n.sends[i];
				const tapPoint = sendTapPoint(slot, cfg.kind);
				const desiredTap = tapPoint === 'pre' ? n.insertOut : tapPoint === 'post' ? n.muteGain : null;
				if (node.tap !== desiredTap) {
					try { if (node.tap) node.tap.disconnect(node.gain); } catch { /* already disconnected */ }
					try { if (desiredTap) desiredTap.connect(node.gain); } catch { /* partial apply must not abort the rest */ }
					node.tap = desiredTap;
				}
				const destWanted = tapPoint !== null && this.busInput !== null;
				if (destWanted !== node.destConnected && this.busInput) {
					try {
						if (destWanted) node.panner.connect(this.busInput);
						else node.panner.disconnect(this.busInput);
					} catch { /* already in desired state */ }
					node.destConnected = destWanted;
				}
				node.gain.gain.value = sendGainValue(slot, cfg.kind, cfg.off === true);
				node.panner.pan.value = Math.min(1, Math.max(-1, slot.pan / 50));
			});
		}
	}

	// メーター実測ピーク dBFS。ステレオはL/R別々に測る(モノラル表記禁止)。
	peakDbfsStereo(trackId: string): {left: number; right: number} {
		const n = this.nodes.get(trackId);
		if (!n) return {left: -Infinity, right: -Infinity};
		const left = new Float32Array(n.analyserLeft.fftSize);
		const right = new Float32Array(n.analyserRight.fftSize);
		n.analyserLeft.getFloatTimeDomainData(left);
		n.analyserRight.getFloatTimeDomainData(right);
		return stereoPeakDbfs(left, right);
	}

	peakDbfs(trackId: string): number {
		const {left, right} = this.peakDbfsStereo(trackId);
		return Math.max(left, right);
	}

	dispose(): void {
		if (this.safetyTimer) clearInterval(this.safetyTimer);
		this.safetyTimer = null;
		this.voiceSettingsUnsubscribe?.();
		this.voiceSettingsUnsubscribe = null;
		this.safetyListeners.clear();
		for (const worklet of this.dynamicsWorklets) {
			worklet.port.postMessage({type: 'dispose'});
			worklet.disconnect();
		}
		this.dynamicsWorklets.clear();
		for (const [key, runtime] of [...this.vstInserts]) this.disposeVstInsert(key, runtime);
		for (const n of this.nodes.values()) {
			for (const node of [
				n.input,
				n.preamp,
				n.insertIn,
				n.insertOut,
				n.fader,
				n.splitter,
				n.panLeftNode,
				n.panRightNode,
				n.monoPanGainLeft,
				n.monoPanGainRight,
				n.monoMerger,
				n.safetySplitter,
				n.safetyAnalyser,
				n.safetyAnalyserRight,
				n.muteGain,
				n.meterSplitter,
				n.analyserLeft,
				n.analyserRight,
				...n.sends.flatMap((send) => [send.gain, send.panner]),
				...n.insertNodes,
			]) {
				node.disconnect();
			}
		}
		this.masterOut.disconnect();
		this.nodes.clear();
	}
}

// ---- 稼働中グラフ登録(processor=publish / preview のどちらか1つ) ----
export type StudioMixerMode = 'publish' | 'preview';
let liveGraph: StudioMixerGraph | null = null;
let liveMode: StudioMixerMode | null = null;

export function registerLiveStudioMixer(graph: StudioMixerGraph, mode: StudioMixerMode): () => void {
	liveGraph = graph;
	liveMode = mode;
	if (mode === 'publish') {
		// Joining a call destroys the preview graph (no orphan preview
		// stacking beside publish); extra input follows to publish,
		// the preview mic stops (processor owns the call mic).
		studioEngine.handlePublishRegistered();
	}
	return () => {
		if (liveGraph === graph) {
			liveGraph = null;
			liveMode = null;
			if (mode === 'publish') studioEngine.handlePublishUnregistered();
		}
	};
}

export function getLiveStudioMixer(): {graph: StudioMixerGraph; mode: StudioMixerMode} | null {
	return liveGraph && liveMode ? {graph: liveGraph, mode: liveMode} : null;
}

// ---- パネル用ファサード ----
// ミキサーは常に経由する。通話中はpublishグラフがそのままMaster OUTを
// 送り、通話外はパネル表示時に同じ入力context leaseでプレビューグラフを
// 自動構築する(有効/無効の操作は存在しない)。
export interface InputSourceState {
	trackId: string;
	source: string | null;
	// 'unconnected' covers the extra track's ─ (未選択) default and any
	// selected-but-not-yet-connected source.
	state: 'connected' | 'unconnected';
	reason: string | null;
}

interface AsioInputSession {
	sessionId: number;
	driverId: string;
	driverName: string;
	destination: MediaStreamAudioDestinationNode;
	unsubscribeFrame: () => void;
	unsubscribeError: () => void;
	unsubscribeStats: () => void;
	inputChannels: number;
	inputChannelNames: Array<string>;
	bufferSize: number;
	nativeSampleRate: number;
	// Measured signal state (add45): the strip status line and debug
	// log name connecting / no-frames / stalled / silent / signal /
	// error from these counters only, never from the selection alone.
	connectedAtMs: number;
	framesReceived: number;
	samplesReceived: number;
	lastFrameAtMs: number | null;
	recentPeakDbfs: number;
	recentPeakAtMs: number;
	peakDbfs: number;
	stallCount: number;
	inStall: boolean;
	resyncCount: number;
	invalidFrameCount: number;
	nativeBufferSwitchCount: number | null;
	nativeFramesReceived: number | null;
	nativeDroppedFrames: number | null;
	nativeRunning: boolean | null;
	firstFrameLogged: boolean;
	firstSignalLogged: boolean;
	silentLogged: boolean;
	lastInstabilityLogAtMs: number;
	lastLoggedDropped: number;
	lastLoggedResyncs: number;
	watchdog: ReturnType<typeof setInterval> | null;
	// Jitter-absorption scheduling cursor (context time of the next
	// frame start) and the not-yet-ended buffer sources, so a resync
	// can drop queued audio instead of letting latency grow unbounded.
	cursor: number;
	scheduled: Array<{source: AudioBufferSourceNode; startAt: number}>;
	stopped: boolean;
}

// ASIO frames arrive ~every 10ms over IPC; schedule them a fixed
// jitter buffer ahead and resync (drop the queue) past the latency
// cap, so a stalled renderer never accumulates seconds of delay.
const ASIO_JITTER_TARGET_SEC = 0.04;
const ASIO_MAX_LATENCY_SEC = 0.25;

class StudioEngineFacade {
	private previewLease: VoiceInputContextLease | null = null;
	private previewGraph: StudioMixerGraph | null = null;
	private previewUnregister: (() => void) | null = null;
	private previewDestination: AudioDestinationNode | null = null;
	private previewMonitorOverride: boolean | null = null;
	private previewMonitorConnected = false;
	private lastConfigs: Array<EngineTrackConfig> = [];
	// Single owner per track input: preview mic, device captures and
	// app-audio all live here; attaching replaces (stops) the old one.
	private inputStreams = new Map<string, {stream: MediaStream; source: MediaStreamAudioSourceNode; attachedGraph: StudioMixerGraph; origin: 'app-audio' | 'other'}>();
	private appAudioConnectGeneration = 0;
	private safetyListeners = new Set<(state: Record<string, SafetyValveTrackState>) => void>();
	private safetyForwardUnsubscribe: (() => void) | null = null;
	private desiredInputSources = new Map<string, string>();
	private inputConnectGenerations = new Map<string, number>();
	// Fixed-mono device single owner: VoiceSettings inputDeviceId
	// (io build35). The mixer IN selector writes that setting; the
	// Fluxer audio settings write the same setting; this subscription
	// is the one place the preview capture follows it. During a call
	// the voice processor owns the capture and switches on the same
	// setting, so no second capture is started here.
	// ASIO input sessions (extra-stereo only): native session + frame
	// subscriptions + scheduling destination, owned per track exactly
	// like inputStreams. stopInputStream is the single teardown, so
	// switching source / ─ / app-audio / panel close all stop the
	// native session and unsubscribe (no leaked driver, no double start).
	private asioInputs = new Map<string, AsioInputSession>();
	private asioPendingConnects = new Map<string, {source: string; promise: Promise<void>}>();
	// ASIO status state machine (add45). Phase transitions are named
	// on screen and in the debug log (切替中: 旧→新 / 接続済み /
	// 失敗), and the error phase is retained until the next selection
	// instead of living in the single overwritten lastError slot.
	private asioPhase: AsioStatusSnapshot['phase'] = 'idle';
	private asioStatusDriverId: string | null = null;
	private asioStatusDriverName: string | null = null;
	private asioStatusError: string | null = null;
	private lastFixedDeviceId: string | null = null;
	private attachedFixedSource: string | null = null;

	constructor() {
		this.lastFixedDeviceId = VoiceSettings.getInputDeviceId();
		this.desiredInputSources.set(
			'fixed-mono',
			fixedMonoSourceForDeviceId(this.lastFixedDeviceId),
		);
		VoiceSettings.subscribe(() => {
			const deviceId = VoiceSettings.getInputDeviceId();
			if (deviceId === this.lastFixedDeviceId) return;
			this.lastFixedDeviceId = deviceId;
			const source = fixedMonoSourceForDeviceId(deviceId);
			this.desiredInputSources.set('fixed-mono', source);
			recordDebugAction(`固定入力デバイス変更: ${source}`);
			// Preview only: publish capture is processor-owned and
			// already switches via the voice engine settings sync.
			if (this.previewGraph && getLiveStudioMixer()?.mode !== 'publish') {
				void this.connectInputDevice('fixed-mono', source).catch((e: unknown) => {
					this.lastError = `入力デバイス接続失敗: ${e instanceof Error ? e.message : String(e)}`;
				});
			}
		});
	}

	// Capture constraints for the fixed mic: the VoiceSettings device
	// is honoured exactly; 'default' keeps the OS default endpoint.
	private fixedMicConstraints(): MediaTrackConstraints {
		const deviceId = VoiceSettings.getInputDeviceId();
		return {
			channelCount: 1,
			sampleRate: 48000,
			echoCancellation: false,
			noiseSuppression: false,
			autoGainControl: false,
			...(deviceId && deviceId !== 'default' && deviceId !== 'communications'
				? {deviceId: {exact: deviceId}}
				: {}),
		};
	}
	// Discord voice consumes Master OUT PCM outside the panel; while
	// active the preview graph must survive panel unmount.
	private externalMasterConsumer = false;
	private previewUsers = 0;
	lastError: string | null = null;

	get running(): boolean {
		return getLiveStudioMixer() !== null;
	}

	get mode(): StudioMixerMode | null {
		return getLiveStudioMixer()?.mode ?? null;
	}

	// Preview monitor: Master OUT reaches the destination only while
	// monitoring. Default is OFF on every strip (feedback guard: the
	// preview mic must not hear the speakers); turning any strip's I
	// (input monitor) button on connects Master OUT to the destination,
	// turning the last one off disconnects it again.
	setPreviewMonitor(enabled: boolean | null): void {
		this.previewMonitorOverride = enabled;
		this.syncPreviewMonitor(this.lastConfigs);
	}

	get previewMonitor(): boolean {
		return this.previewMonitorConnected;
	}

	private syncPreviewMonitor(configs: Array<EngineTrackConfig>): void {
		if (!this.previewGraph || !this.previewLease) return;
		const anyMonitor = configs.some((c) => c.monitor === true);
		const wanted = this.previewMonitorOverride ?? anyMonitor;
		this.previewDestination = this.previewLease.context.destination;
		if (wanted && !this.previewMonitorConnected) {
			this.previewGraph.masterOut.connect(this.previewDestination);
			this.previewMonitorConnected = true;
		} else if (!wanted && this.previewMonitorConnected) {
			this.previewGraph.masterOut.disconnect(this.previewDestination);
			this.previewMonitorConnected = false;
		}
	}

	// Panel mount/unmount ownership: preview (mic capture) lives only
	// while a panel or an external Master OUT consumer needs it.
	async acquirePreview(configs: Array<EngineTrackConfig>): Promise<void> {
		this.previewUsers++;
		try {
			await this.ensurePreview(configs);
		} catch (e) {
			this.previewUsers = Math.max(0, this.previewUsers - 1);
			throw e;
		}
	}

	releasePreview(): void {
		this.previewUsers = Math.max(0, this.previewUsers - 1);
		if (this.previewUsers === 0 && !this.externalMasterConsumer) this.closePreview();
	}

	handlePublishUnregistered(): void {
		// Call ended with a panel still open: rebuild preview instead
		// of leaving a dead mixer on the disposed publish graph.
		this.attachSafetyForwarding();
		if ((this.previewUsers > 0 || this.externalMasterConsumer) && this.lastConfigs.length > 0) {
			void this.ensurePreview(this.lastConfigs).catch((e: unknown) => {
				this.lastError = e instanceof Error ? e.message : String(e);
			});
		}
	}

	async ensurePreview(configs: Array<EngineTrackConfig>): Promise<void> {
		this.lastError = null;
		this.lastConfigs = configs;
		this.desiredInputSources.set(
			'fixed-mono',
			fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId()),
		);
		const live = getLiveStudioMixer();
		if (live && live.mode === 'publish') {
			// 通話中: Master OUTは既にpublish経路内。別捕捉・別contextは作らない。
			live.graph.applyConfigs(configs);
			this.syncInputStreamsToLiveGraph();
			this.retryMissingDeviceInputs(configs);
			return;
		}
		if (this.previewGraph) {
			// Idempotent: a second ensurePreview reuses the one preview
			// graph/lease/mic instead of stacking orphans.
			const desiredFixed = this.desiredInputSources.get('fixed-mono');
			if (desiredFixed && this.attachedFixedSource !== desiredFixed) {
				void this.connectInputDevice('fixed-mono', desiredFixed).catch((e: unknown) => {
					this.lastError = `入力デバイス接続失敗: ${e instanceof Error ? e.message : String(e)}`;
				});
			}
			this.previewGraph.applyConfigs(configs);
			this.syncPreviewMonitor(configs);
			this.syncInputStreamsToLiveGraph();
			this.retryMissingDeviceInputs(configs);
			await this.previewLease?.context.resume();
			return;
		}
		const lease = acquireVoiceInputContext();
		if (!lease) throw new Error('音声入力AudioContextを取得できません');
		const ctx = lease.context;
		let graph: StudioMixerGraph;
		try {
			graph = new StudioMixerGraph(ctx, configs);
		} catch (e) {
			lease.release();
			throw e;
		}
		graph.monitorSoloBypass = true;
		this.previewLease = lease;
		this.previewGraph = graph;
		this.previewUnregister = registerLiveStudioMixer(graph, 'preview');
		this.attachSafetyForwarding();
		if (graph.sampleRateWarning) this.lastError = graph.sampleRateWarning;
		this.syncPreviewMonitor(configs);
		// Fixed-mono mic is owned by inputStreams (single owner): a
		// later device switch stops this capture instead of summing.
		// A desired device source replaces the default mic entirely.
		const desiredFixed = fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId());
		this.desiredInputSources.set('fixed-mono', desiredFixed);
		if (!desiredFixed?.startsWith('device:') && !this.inputStreams.has('fixed-mono')) {
			try {
				const mic = await navigator.mediaDevices.getUserMedia({
					audio: this.fixedMicConstraints(),
				});
				// Call joined while the mic was pending: the preview
				// graph is gone and attaching would double the
				// processor mic on publish fixed-mono.
				if (this.previewGraph !== graph) {
					for (const t of mic.getTracks()) t.stop();
					return;
				}
				this.attachInputStream('fixed-mono', mic);
			} catch (e) {
				this.lastError = `マイク取得失敗: ${e instanceof Error ? e.message : String(e)}`;
			}
		}
		for (const cfg of configs) {
			if (this.previewGraph !== graph) return;
			const desired = this.desiredInputSources.get(cfg.kind) ?? cfg.inputSource;
			if (desired && desired.startsWith('device:')) {
				try {
					await this.connectInputDevice(cfg.kind, desired);
				} catch (e) {
					// No fallback to the Windows default device: capturing
					// a different device than selected (SPDIF/ADAT chosen,
					// default captured) is the build35 NG itself. The
					// failure is named and panel re-display retries.
					this.lastError = `入力デバイス接続失敗（既定デバイスへは切り替えません）: ${e instanceof Error ? e.message : String(e)}`;
					recordDebugAction(`固定入力接続失敗・既定フォールバックなし: ${desired}`);
				}
			}
		}
		this.syncInputStreamsToLiveGraph();
		await ctx.resume();
	}

	// Panel re-display retries a desired device input that failed
	// earlier (gone device replugged); without this one failure stuck
	// until manual reselection.
	private retryMissingDeviceInputs(configs: Array<EngineTrackConfig>): void {
		for (const cfg of configs) {
			const trackId = cfg.kind === 'fixed-mono' ? 'fixed-mono' : cfg.kind === 'extra-stereo' ? 'extra-stereo' : null;
			if (!trackId || this.inputStreams.has(trackId)) continue;
			// Publish graph: processor owns fixed-mono mic; a second capture
			// here doubles the mic (build34 double-path NG).
			if (trackId === 'fixed-mono' && getLiveStudioMixer()?.mode === 'publish') continue;
			const desired = this.desiredInputSources.get(cfg.kind) ?? cfg.inputSource;
			if (desired && desired.startsWith('device:')) {
				void this.connectInputDevice(cfg.kind, desired).catch((e: unknown) => {
					this.lastError = `入力デバイス接続失敗: ${e instanceof Error ? e.message : String(e)}`;
				});
			}
		}
	}

	// 追加入力へアプリ音声(画面共有の音声トラック)を接続する
	private stopInputStream(trackId: string): void {
		this.stopAsioInput(trackId);
		if (trackId === 'fixed-mono') this.attachedFixedSource = null;
		const existing = this.inputStreams.get(trackId);
		if (!existing) return;
		try { existing.source.disconnect(); } catch { /* already disconnected */ }
		for (const t of existing.stream.getTracks()) t.stop();
		this.inputStreams.delete(trackId);
	}

	private attachInputStream(trackId: string, stream: MediaStream, origin: 'app-audio' | 'other' = 'other'): void {
		const live = getLiveStudioMixer();
		if (!live || (trackId === 'fixed-mono' && live.mode === 'publish')) { for (const t of stream.getTracks()) t.stop(); return; }
		if (trackId === 'fixed-mono') {
			// Name the actually captured device in the debug log and
			// verify it against the single-owner selection: exact
			// deviceId in, getSettings().deviceId + label out. A
			// substituted (Windows default) capture is rejected, never
			// silently used (io build35 SPDIF/ADAT未反映).
			const expectedId = VoiceSettings.getInputDeviceId();
			const audioTrack = stream.getAudioTracks()[0];
			const actualId = audioTrack?.getSettings?.().deviceId;
			const label = audioTrack?.label || '不明';
			recordDebugAction(
				`固定入力捕捉実デバイス: label=${label} deviceId=${actualId || '不明'} 要求deviceId=${expectedId}`,
			);
			if (
				expectedId &&
				expectedId !== 'default' &&
				expectedId !== 'communications' &&
				actualId &&
				actualId !== expectedId
			) {
				for (const t of stream.getTracks()) t.stop();
				this.stopInputStream('fixed-mono');
				throw new Error(
					`固定入力デバイス不一致: 要求deviceId=${expectedId} 実際=${label} (${actualId})。既定デバイスへは切り替えません`,
				);
			}
		}
		// Switching devices replaces the old capture instead of stacking it.
		this.stopInputStream(trackId);
		// Never stop the video track of an app/system capture here: the
		// native-audio bridge cleanup is patched onto its stop/ended and
		// would kill the substituted audio track. It stays alive disabled
		// (AppAudioCapture) until stopInputStream ends the whole capture.
		const source = live.graph.context.createMediaStreamSource(stream);
		source.connect(live.graph.inputNode(trackId));
		this.inputStreams.set(trackId, {stream, source, attachedGraph: live.graph, origin});
		if (trackId === 'fixed-mono') {
			this.attachedFixedSource =
				this.desiredInputSources.get('fixed-mono') ??
				fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId());
			recordDebugAction(`固定入力接続: ${this.attachedFixedSource}`);
		}
	}

	// A stream connected to the preview graph must follow the mixer when
	// the publish graph replaces it (joining a call), otherwise the
	// extra-stereo track silently feeds a disposed graph. Same input
	// AudioContext lease, so the source node can be re-pointed.
	private syncInputStreamsToLiveGraph(): void {
		const live = getLiveStudioMixer();
		if (!live) return;
		for (const [trackId, entry] of this.inputStreams) {
			if (entry.attachedGraph === live.graph) continue;
			try { entry.source.disconnect(); } catch { /* old graph disposed */ }
			const source =
				entry.source.context === live.graph.context
					? entry.source
					: live.graph.context.createMediaStreamSource(entry.stream);
			source.connect(live.graph.inputNode(trackId));
			entry.source = source;
			entry.attachedGraph = live.graph;
		}
	}

	// sourceId: desktopCapturer window/screen id chosen on the app-audio
	// selection screen. Capture goes through AppAudioCapture (native arm
	// + source intent); bare getDisplayMedia returns video only and the
	// picker hook cancels intent-less requests, which was the real-device
	// "no selection screen / extra track silent" NG.
	async connectAppAudio(sourceId?: string | null): Promise<void> {
		const live = getLiveStudioMixer();
		if (!live) throw new Error('ミキサープレビュー/通話グラフがありません');
		// A pending ASIO/device connect for the extra track must not
		// attach over the app audio chosen after it.
		this.inputConnectGenerations.set(
			'extra-stereo',
			(this.inputConnectGenerations.get('extra-stereo') ?? 0) + 1,
		);
		const generation = ++this.appAudioConnectGeneration;
		try {
			const stream = await captureAppAudioStream(sourceId);
			if (generation !== this.appAudioConnectGeneration) {
				// Cancelled while the picker/capture was pending: the late
				// completion is disconnected immediately and never attached,
				// so a previous extra input (if any) stays untouched.
				for (const t of stream.getTracks()) t.stop();
				return;
			}
			this.attachInputStream('extra-stereo', stream, 'app-audio');
			// Single owner: desired source follows the live connection,
			// so a preview rebuild does not resurrect a stale device.
			this.desiredInputSources.set('extra-stereo', 'アプリ音声（ステレオ）');
			this.lastError = null;
		} catch (e) {
			if (generation !== this.appAudioConnectGeneration) return;
			this.lastError = `アプリ音声接続失敗: ${e instanceof Error ? e.message : String(e)}`;
			throw e;
		}
	}

	// Picker cancel: invalidate any pending connectAppAudio so its late
	// completion is discarded above. An already-connected app audio
	// keeps playing (cancel only aborts the pending pick).
	cancelAppAudioConnect(): void {
		this.appAudioConnectGeneration++;
	}

	// Explicit disconnect of the app-audio extra input (also cancels a
	// pending connect). A device capture on the same track is not app
	// audio and is left alone.
	disconnectAppAudio(): void {
		this.appAudioConnectGeneration++;
		this.inputConnectGenerations.set(
			'extra-stereo',
			(this.inputConnectGenerations.get('extra-stereo') ?? 0) + 1,
		);
		if (this.inputStreams.get('extra-stereo')?.origin === 'app-audio') {
			this.stopInputStream('extra-stereo');
		}
	}


	// ASIO status snapshot for the strip status line (add45). Signal
	// classification comes from measured counters only; a selected
	// but dead/silent session can never present as 音あり.
	asioStatus(): AsioStatusSnapshot {
		const session = this.asioInputs.get('extra-stereo') ?? null;
		const now = performance.now();
		const recentPeakDbfs =
			session && now - session.recentPeakAtMs <= 1000 ? session.recentPeakDbfs : -Infinity;
		const base = {
			phase: this.asioPhase,
			driverId: session?.driverId ?? this.asioStatusDriverId,
			driverName: session?.driverName ?? this.asioStatusDriverName,
			sessionId: session?.sessionId ?? null,
			inputChannels: session ? session.inputChannels : null,
			inputChannelNames: session
				? session.inputChannelNames
				: [],
			bufferSize: session ? session.bufferSize : null,
			nativeSampleRate: session
				? session.nativeSampleRate
				: null,
			framesReceived: session?.framesReceived ?? 0,
			samplesReceived: session?.samplesReceived ?? 0,
			lastFrameAgeMs: session?.lastFrameAtMs != null ? now - session.lastFrameAtMs : null,
			connectedForMs: session ? now - session.connectedAtMs : null,
			recentPeakDbfs,
			peakDbfs: session?.peakDbfs ?? -Infinity,
			stallCount: session?.stallCount ?? 0,
			resyncCount: session?.resyncCount ?? 0,
			invalidFrameCount: session?.invalidFrameCount ?? 0,
			nativeBufferSwitchCount: session?.nativeBufferSwitchCount ?? null,
			nativeFramesReceived: session?.nativeFramesReceived ?? null,
			nativeDroppedFrames: session?.nativeDroppedFrames ?? null,
			nativeRunning: session?.nativeRunning ?? null,
			error: this.asioStatusError,
		};
		return {...base, signal: classifyAsioSignal(base)};
	}

	// Manual reconnect for the strip button: reselecting the same
	// driver in the <select> fires no change event, and a stalled
	// session used to be a silent no-op. This stops the current
	// session (named) and connects the desired ASIO source again.
	async reconnectAsioInput(): Promise<void> {
		const desired = this.desiredInputSources.get('extra-stereo') ?? null;
		const driverId = desired ? parseAsioSource(desired) : this.asioStatusDriverId;
		if (!driverId) throw new Error('ASIOドライバが選択されていません');
		const source = desired && parseAsioSource(desired) ? desired : `device:asio:${driverId}`;
		recordDebugAction(
			`ASIO再接続要求: driver=${this.asioStatusDriverName ?? driverId} 状態=${formatAsioStatus(this.asioStatus())}`,
		);
		this.stopInputStream('extra-stereo');
		// Fresh generation so the reconnect is never stale-guarded by
		// the connect it replaces.
		const generation = (this.inputConnectGenerations.get('extra-stereo') ?? 0) + 1;
		this.inputConnectGenerations.set('extra-stereo', generation);
		this.desiredInputSources.set('extra-stereo', source);
		await this.joinAsioConnect(source, driverId, () =>
			this.inputConnectGenerations.get('extra-stereo') !== generation,
		);
	}

	private setAsioPhase(
		phase: AsioStatusSnapshot['phase'],
		driverId: string | null,
		driverName: string | null,
		error: string | null = null,
	): void {
		this.asioPhase = phase;
		if (driverId !== null) this.asioStatusDriverId = driverId;
		if (driverName !== null) this.asioStatusDriverName = driverName;
		this.asioStatusError = error;
	}

	// Watchdog: names frame stalls / recovery / prolonged silence /
	// instability growth in the debug log even while the panel is
	// closed, so a later log dump can separate driver-stall,
	// silent-channels and renderer-resync instead of guessing.
	private asioWatchdogTick(session: AsioInputSession): void {
		if (session.stopped || this.asioInputs.get('extra-stereo') !== session) return;
		const now = performance.now();
		const ageMs = session.lastFrameAtMs != null ? now - session.lastFrameAtMs : now - session.connectedAtMs;
		if (ageMs >= ASIO_STALL_MS && !session.inStall) {
			session.inStall = true;
			session.stallCount++;
			recordDebugAction(
				`ASIOフレーム停止: driver=${session.driverName} 最終フレームから${(ageMs / 1000).toFixed(1)}秒 ${ASIO_STALL_CONTENTION_HINT} ` +
					`frames=${session.framesReceived} bufferSwitch=${session.nativeBufferSwitchCount ?? '不明'} ` +
					`nativeFrames=${session.nativeFramesReceived ?? '不明'} dropped=${session.nativeDroppedFrames ?? '不明'} ` +
					`resync=${session.resyncCount}`,
			);
		}
		if (
			session.framesReceived > 0 &&
			!session.silentLogged &&
			now - session.connectedAtMs >= 3000 &&
			session.peakDbfs < ASIO_SIGNAL_THRESHOLD_DBFS
		) {
			session.silentLogged = true;
			recordDebugAction(
				`ASIO無音継続: driver=${session.driverName} フレーム受信中だがピーク${Number.isFinite(session.peakDbfs) ? session.peakDbfs.toFixed(1) : '-∞'}dBFS ` +
					`（捕捉は先頭2ch: ${session.inputChannelNames.join(', ') || '不明'}。機器側ルーティング確認）`,
			);
		}
		const dropped = session.nativeDroppedFrames ?? 0;
		if (
			(dropped > session.lastLoggedDropped || session.resyncCount > session.lastLoggedResyncs) &&
			now - session.lastInstabilityLogAtMs >= 5000
		) {
			session.lastInstabilityLogAtMs = now;
			session.lastLoggedDropped = dropped;
			session.lastLoggedResyncs = session.resyncCount;
			recordDebugAction(
				`ASIO入力不安定: driver=${session.driverName} dropped=${dropped} resync=${session.resyncCount} ` +
					`stall=${session.stallCount} frames=${session.framesReceived} bufferSwitch=${session.nativeBufferSwitchCount ?? '不明'}`,
			);
		}
	}

	// ASIO teardown, called from stopInputStream (the single input
	// owner): unsubscribe first so no frame schedules into a dead
	// destination, drop queued buffer sources, then stop the native
	// session. Fire-and-forget with a named debug record on failure;
	// the local session is gone either way and never double-starts.
	private stopAsioInput(trackId: string): void {
		const session = this.asioInputs.get(trackId);
		if (!session) return;
		this.asioInputs.delete(trackId);
		session.stopped = true;
		if (session.watchdog) clearInterval(session.watchdog);
		session.watchdog = null;
		session.unsubscribeFrame();
		session.unsubscribeError();
		session.unsubscribeStats();
		// Phase: an error stays named until the next selection, and a
		// switch already in flight (connecting to another driver)
		// keeps its connecting phase; only a plain stop goes idle.
		if (this.asioPhase === 'connected' && this.asioStatusDriverId === session.driverId) {
			this.setAsioPhase('idle', session.driverId, session.driverName);
		}
		for (const queued of session.scheduled) {
			try { queued.source.stop(); } catch { /* already ended */ }
			try { queued.source.disconnect(); } catch { /* already disconnected */ }
		}
		session.scheduled = [];
		try { session.destination.disconnect(); } catch { /* no outputs */ }
		recordDebugAction(`ASIO入力停止: driver=${session.driverName} driverId=${session.driverId} frames=${session.framesReceived} stall=${session.stallCount} resync=${session.resyncCount} dropped=${session.nativeDroppedFrames ?? '不明'}`);
		void getElectronAPI()
			?.stopAsioInput?.({sessionId: session.sessionId})
			.catch((e: unknown) => {
				recordDebugAction(
					`ASIO入力停止失敗: driver=${session.driverName} ${e instanceof Error ? e.message : String(e)}`,
				);
			});
	}

	// One ASIO frame (~10ms interleaved Float32 stereo at 48kHz) into
	// the session destination. The cursor keeps a fixed jitter buffer
	// ahead of the context clock; underrun or latency past the cap
	// resyncs by dropping queued sources instead of drifting.
	private scheduleAsioFrame(
		session: AsioInputSession,
		frame: {sessionId: number; sampleRate: 48000; channels: 2; samples: ArrayBuffer},
	): void {
		if (session.stopped || frame.sessionId !== session.sessionId) return;
		if (
			frame.sampleRate !== 48000 ||
			frame.channels !== 2 ||
			!frame.samples ||
			frame.samples.byteLength % 4 !== 0
		) {
			session.invalidFrameCount++;
			return;
		}
		const interleaved = new Float32Array(frame.samples);
		const frames = Math.floor(interleaved.length / 2);
		if (frames <= 0) {
			session.invalidFrameCount++;
			return;
		}
		// Measured signal state (add45): frame arrival, recent peak
		// and stall recovery are recorded, so silent channels, a
		// stalled driver and real signal are distinguishable.
		const arrivedAtMs = performance.now();
		let framePeak = 0;
		for (let i = 0; i < interleaved.length; i++) {
			const v = Math.abs(interleaved[i]);
			if (v > framePeak) framePeak = v;
		}
		const framePeakDbfs = framePeak > 0 ? 20 * Math.log10(framePeak) : -Infinity;
		session.framesReceived++;
		session.samplesReceived += frames;
		session.lastFrameAtMs = arrivedAtMs;
		if (framePeakDbfs > session.peakDbfs) session.peakDbfs = framePeakDbfs;
		if (arrivedAtMs - session.recentPeakAtMs > 1000 || framePeakDbfs > session.recentPeakDbfs) {
			session.recentPeakDbfs = framePeakDbfs;
			session.recentPeakAtMs = arrivedAtMs;
		}
		if (!session.firstFrameLogged) {
			session.firstFrameLogged = true;
			recordDebugAction(
				`ASIO初フレーム: driver=${session.driverName} ch=${session.inputChannelNames.join(', ') || '不明'} ピーク${Number.isFinite(framePeakDbfs) ? framePeakDbfs.toFixed(1) : '-∞'}dBFS`,
			);
		}
		if (session.inStall) {
			session.inStall = false;
			recordDebugAction(
				`ASIOフレーム復旧: driver=${session.driverName} stall=${session.stallCount} frames=${session.framesReceived}`,
			);
		}
		if (!session.firstSignalLogged && framePeakDbfs >= ASIO_SIGNAL_THRESHOLD_DBFS) {
			session.firstSignalLogged = true;
			recordDebugAction(
				`ASIO音あり確認: driver=${session.driverName} ch=${session.inputChannelNames.join(', ') || '不明'} ピーク${framePeakDbfs.toFixed(1)}dBFS`,
			);
		}
		const ctx = session.destination.context;
		const buffer = ctx.createBuffer(2, frames, 48000);
		const left = buffer.getChannelData(0);
		const right = buffer.getChannelData(1);
		for (let i = 0; i < frames; i++) {
			left[i] = interleaved[i * 2];
			right[i] = interleaved[i * 2 + 1];
		}
		const now = ctx.currentTime;
		if (session.cursor < now + 0.01 || session.cursor > now + ASIO_MAX_LATENCY_SEC) {
			// A resync drops queued audio (audible gap): count it as
			// measured instability instead of hiding it.
			if (session.framesReceived > 1) session.resyncCount++;
			for (const queued of session.scheduled) {
				if (queued.startAt > now) {
					try { queued.source.stop(); } catch { /* already ended */ }
					try { queued.source.disconnect(); } catch { /* already disconnected */ }
				}
			}
			session.scheduled = session.scheduled.filter((queued) => queued.startAt <= now);
			session.cursor = now + ASIO_JITTER_TARGET_SEC;
		}
		const source = ctx.createBufferSource();
		source.buffer = buffer;
		source.connect(session.destination);
		const startAt = session.cursor;
		source.start(startAt);
		session.cursor = startAt + frames / 48000;
		const entry = {source, startAt};
		session.scheduled.push(entry);
		source.onended = () => {
			const index = session.scheduled.indexOf(entry);
			if (index >= 0) session.scheduled.splice(index, 1);
			try { source.disconnect(); } catch { /* already disconnected */ }
		};
	}

	private async joinAsioConnect(source: string, driverId: string, stale: () => boolean): Promise<void> {
		const promise = this.connectAsioInput(source, driverId, stale);
		this.asioPendingConnects.set('extra-stereo', {source, promise});
		try {
			await promise;
		} finally {
			if (this.asioPendingConnects.get('extra-stereo')?.promise === promise) {
				this.asioPendingConnects.delete('extra-stereo');
			}
		}
	}

	// ASIO extra input: start the native session, feed its frames
	// through a MediaStreamDestination into the same attachInputStream
	// single entrance every other source uses (single chain, no second
	// publish path). Failure is a named error; there is deliberately
	// no getUserMedia/default-device fallback (capturing a different
	// device than selected is the build35 NG itself).
	private async connectAsioInput(
		source: string,
		driverId: string,
		stale: () => boolean,
	): Promise<void> {
		const trackId = 'extra-stereo';
		const existing = this.asioInputs.get(trackId);
		if (existing && existing.driverId === driverId && !existing.stopped) {
			// Same driver already live: keep it only while frames are
			// actually arriving. A stalled/dead session must restart
			// on reselection instead of silently staying silent
			// (io「音が乗るときと乗らないときがある」).
			const ageMs =
				existing.lastFrameAtMs != null
					? performance.now() - existing.lastFrameAtMs
					: performance.now() - existing.connectedAtMs;
			if (ageMs < ASIO_STALL_MS) return;
			recordDebugAction(
				`ASIO再接続（フレーム停止のため）: driver=${existing.driverName} 最終フレームから${(ageMs / 1000).toFixed(1)}秒`,
			);
			this.stopInputStream(trackId);
		}
		// Switching state is named (add45): 旧→新 on screen + log.
		const switchFrom =
			existing && !existing.stopped
				? existing.driverName
				: this.asioPhase === 'connected' || this.asioPhase === 'error'
					? this.asioStatusDriverName
					: null;
		this.setAsioPhase('connecting', driverId, switchFrom && switchFrom !== driverId ? null : this.asioStatusDriverName);
		recordDebugAction(
			`ASIO切替中: ${switchFrom ?? '未接続'} → driverId=${driverId}（接続完了まで音は乗りません）`,
		);
		const failConnect = (rawMessage: string): Error => {
			// OBS/DAW contention stages get the separation procedure
			// appended (possibility, never an asserted culprit).
			const guidance = asioContentionGuidance(rawMessage);
			const message = guidance ? `${rawMessage}。${guidance}` : rawMessage;
			this.setAsioPhase('error', driverId, this.asioStatusDriverName, message);
			recordDebugAction(`ASIO切替失敗: ${switchFrom ?? '未接続'} → driverId=${driverId}: ${message}`);
			return new Error(message);
		};
		const api = getElectronAPI();
		if (!api?.startAsioInput || !api.onAsioInputFrame || !api.onAsioInputError || !api.stopAsioInput) {
			throw failConnect(
				`ASIO入力を利用できません（ネイティブ部品がありません）: ${source}（既定デバイスへは切り替えません）`,
			);
		}
		let started: Awaited<ReturnType<NonNullable<typeof api.startAsioInput>>>;
		try {
			started = await api.startAsioInput({driverId});
		} catch (e) {
			throw failConnect(
				`ASIO入力接続失敗（driverId=${driverId}）: ${e instanceof Error ? e.message : String(e)}（既定デバイスへは切り替えません）`,
			);
		}
		const stopNative = () => {
			void api.stopAsioInput?.({sessionId: started.sessionId}).catch(() => {});
		};
		if (stale()) {
			// A newer selection won while the driver was opening: stop
			// this session immediately, never attach it. Named so a
			// superseded switch is not mistaken for a silent failure;
			// the newer selection owns the phase from here.
			stopNative();
			recordDebugAction(`ASIO切替中止（新しい選択が優先）: driver=${started.driverName || driverId}`);
			return;
		}
		if (
			!started ||
			typeof started.sessionId !== 'number' ||
			started.sampleRate !== 48000 ||
			started.channels !== 2
		) {
			stopNative();
			throw failConnect(
				`ASIO入力接続失敗（driverId=${driverId}）: 48kHzステレオ契約を満たしません（既定デバイスへは切り替えません）`,
			);
		}
		const live = getLiveStudioMixer();
		if (!live) {
			// Selection is remembered in desiredInputSources; the next
			// ensurePreview reapplies it. Do not leak a native session
			// with no graph to feed. Named as 待機中, never as connected.
			stopNative();
			this.setAsioPhase('waiting', driverId, started.driverName || driverId);
			recordDebugAction(
				`ASIO待機中: driver=${started.driverName || driverId} ミキサー未起動のため未接続（起動時に接続します）`,
			);
			return;
		}
		const destination = live.graph.context.createMediaStreamDestination();
		destination.channelCount = 2;
		destination.channelCountMode = 'explicit';
		destination.channelInterpretation = 'speakers';
		const session: AsioInputSession = {
			sessionId: started.sessionId,
			driverId,
			driverName: started.driverName || driverId,
			destination,
			unsubscribeFrame: () => {},
			unsubscribeError: () => {},
			unsubscribeStats: () => {},
			inputChannels: started.inputChannels ?? 0,
			inputChannelNames: started.inputChannelNames ?? [],
			bufferSize: started.bufferSize ?? 0,
			nativeSampleRate: started.nativeSampleRate ?? 0,
			connectedAtMs: performance.now(),
			framesReceived: 0,
			samplesReceived: 0,
			lastFrameAtMs: null,
			recentPeakDbfs: -Infinity,
			recentPeakAtMs: 0,
			peakDbfs: -Infinity,
			stallCount: 0,
			inStall: false,
			resyncCount: 0,
			invalidFrameCount: 0,
			nativeBufferSwitchCount: null,
			nativeFramesReceived: null,
			nativeDroppedFrames: null,
			nativeRunning: null,
			firstFrameLogged: false,
			firstSignalLogged: false,
			silentLogged: false,
			lastInstabilityLogAtMs: 0,
			lastLoggedDropped: 0,
			lastLoggedResyncs: 0,
			watchdog: null,
			cursor: 0,
			scheduled: [],
			stopped: false,
		};
		// Native stats (bufferSwitch/dropped) separate driver-side
		// stalls from renderer-side gaps in the status + log.
		if (api.onAsioInputStats) {
			session.unsubscribeStats = api.onAsioInputStats((stats) => {
				if (stats.sessionId !== session.sessionId || session.stopped) return;
				session.nativeBufferSwitchCount = stats.bufferSwitchCount;
				session.nativeFramesReceived = stats.framesReceived;
				session.nativeDroppedFrames = stats.droppedFrames;
				session.nativeRunning = stats.running;
			});
		}
		session.unsubscribeFrame = api.onAsioInputFrame((frame) => {
			this.scheduleAsioFrame(session, frame);
		});
		session.unsubscribeError = api.onAsioInputError((error) => {
			if (error.sessionId !== session.sessionId || session.stopped) return;
			this.lastError =
				`ASIO入力エラー（${session.driverName}）: ${error.message}（既定デバイスへは切り替えません）`;
			// Error phase is retained on the strip until the next
			// selection (lastError alone gets overwritten).
			this.lastError = `${this.lastError}。${ASIO_STALL_CONTENTION_HINT}`;
			this.setAsioPhase('error', session.driverId, session.driverName, this.lastError);
			recordDebugAction(
				`ASIO入力エラー: driver=${session.driverName} ${error.message} frames=${session.framesReceived} stall=${session.stallCount} resync=${session.resyncCount} dropped=${session.nativeDroppedFrames ?? '不明'}`,
			);
			if (this.asioInputs.get(trackId) === session) {
				this.stopInputStream(trackId);
			} else {
				// Error raced the attach below: tear down directly so
				// no dead session is registered as connected.
				session.stopped = true;
				if (session.watchdog) clearInterval(session.watchdog);
				session.unsubscribeFrame();
				session.unsubscribeError();
				session.unsubscribeStats();
				stopNative();
			}
		});
		try {
			// attachInputStream stops the previous source (including a
			// previous ASIO session) under the single-owner rule; this
			// session registers only after that teardown has run.
			this.attachInputStream(trackId, destination.stream);
		} catch (e) {
			session.stopped = true;
			if (session.watchdog) clearInterval(session.watchdog);
			session.unsubscribeFrame();
			session.unsubscribeError();
			session.unsubscribeStats();
			stopNative();
			throw failConnect(
				`ASIO入力接続失敗（${session.driverName}）: ${e instanceof Error ? e.message : String(e)}（既定デバイスへは切り替えません）`,
			);
		}
		if (session.stopped || !this.inputStreams.has(trackId)) {
			session.stopped = true;
			if (session.watchdog) clearInterval(session.watchdog);
			session.unsubscribeFrame();
			session.unsubscribeError();
			session.unsubscribeStats();
			stopNative();
			this.stopInputStream(trackId);
			throw failConnect(
				this.lastError ??
					`ASIO入力接続失敗（${session.driverName}）: 入力へ接続できませんでした（既定デバイスへは切り替えません）`,
			);
		}
		this.asioInputs.set(trackId, session);
		this.setAsioPhase('connected', driverId, session.driverName);
		session.watchdog = setInterval(() => this.asioWatchdogTick(session), 500);
		recordDebugAction(
			`ASIO切替完了: ${switchFrom ?? '未接続'} → ${session.driverName} ` +
				`driverId=${driverId} channels=${started.inputChannelNames?.join(', ') || '不明'}（先頭2ch捕捉） ` +
				`sampleRate=48000 nativeSampleRate=${started.nativeSampleRate} bufferSize=${started.bufferSize} ` +
				`（音あり/無音はフレーム実測で表示します）`,
		);
	}

	// IN selector device wiring: device:audioinput:<id> captures that input
	// into the track; device:audiooutput:<id> (extra track) captures system
	// output via the display-media loopback picker. App-audio label keeps
	// the existing connectAppAudio path.
	async connectInputDevice(kind: EngineTrackConfig['kind'], source: string): Promise<void> {
		const asioDriverId = parseAsioSource(source);
		if (asioDriverId !== null && kind !== 'extra-stereo') {
			throw new Error(`ASIO入力は追加入力（extra-stereo）専用です: ${source}`);
		}
		// Same-driver re-select joins the in-flight connect (no double
		// start, no generation bump marking it stale).
		const pendingAsio = asioDriverId !== null ? this.asioPendingConnects.get('extra-stereo') : undefined;
		if (pendingAsio?.source === source) return pendingAsio.promise;
		// Generation guard (same shape as app-audio): a slow earlier
		// connect must not replace a newer selection on completion.
		const generation = (this.inputConnectGenerations.get(kind) ?? 0) + 1;
		this.inputConnectGenerations.set(kind, generation);
		const stale = () => this.inputConnectGenerations.get(kind) !== generation;
		// Remember the selection even before a graph exists; ensurePreview
		// reapplies it when the graph is built.
		if (kind === 'extra-stereo' && asioDriverId === null && this.asioPhase !== 'idle') {
			// Switching away from ASIO is named too, and the strip
			// status clears instead of showing a stale ASIO state.
			recordDebugAction(
				`ASIO切替: ${this.asioStatusDriverName ?? 'ASIO'} → ${source}（ASIOセッションを停止します）`,
			);
			this.setAsioPhase('idle', this.asioStatusDriverId, this.asioStatusDriverName);
		}
		this.desiredInputSources.set(kind, source);
		const live = getLiveStudioMixer();
		if (kind === 'fixed-mono' && live?.mode === 'publish') {
			// 通話中はprocessorが固定マイク捕捉を所有し、VoiceSettings
			// inputDeviceId変更で捕捉を切り替える。ここで別捕捉を
			// 作って即停止する旧経路が「ミキサーで変えても反映
			// されない」実機NGの根だったため、捕捉は作らない。
			recordDebugAction(`固定入力デバイス変更（通話中・processor切替）: ${source}`);
			return;
		}
		if (source === '─') {
			// 未選択: actually disconnect the track input (and cancel any
			// pending app-audio pick so its late completion cannot attach).
			this.appAudioConnectGeneration++;
			const trackId = kind === 'fixed-mono' ? 'fixed-mono' : 'extra-stereo';
			this.stopInputStream(trackId);
			return;
		}
		if (!live) {
			if (asioDriverId !== null) {
				this.setAsioPhase('waiting', asioDriverId, this.asioStatusDriverName);
				recordDebugAction(
					`ASIO待機中: driverId=${asioDriverId} ミキサー未起動のため未接続（起動時に接続します）`,
				);
			}
			return;
		}
		if (asioDriverId !== null) return this.joinAsioConnect(source, asioDriverId, stale);
		if (source === 'アプリ音声（ステレオ）') return this.connectAppAudio();
		if (kind === 'fixed-mono' && source === 'マイク（モノラル）') {
			// Back to the default mic: replaces (stops) any device
			// capture on the fixed track, single owner maintained.
			const mic = await navigator.mediaDevices.getUserMedia({
				audio: this.fixedMicConstraints(),
			});
			if (stale()) { for (const t of mic.getTracks()) t.stop(); return; }
			this.attachInputStream('fixed-mono', mic);
			return;
		}
		const m = /^device:(audioinput|audiooutput):(.+)$/.exec(source);
		if (!m) throw new Error(`入力デバイスが未確定です: ${source}`);
		const trackId = kind === 'fixed-mono' ? 'fixed-mono' : 'extra-stereo';
		let stream: MediaStream;
		if (m[1] === 'audioinput') {
			stream = await navigator.mediaDevices.getUserMedia({
				audio: {
					deviceId: {exact: m[2]},
					channelCount: kind === 'fixed-mono' ? 1 : 2,
					sampleRate: 48000,
					echoCancellation: false,
					noiseSuppression: false,
					autoGainControl: false,
				},
			});
		} else {
			// Separate-output loopback: armed system capture via
			// AppAudioCapture, narrowed to the selected playback endpoint.
			// The IN selector now emits native endpoint ids ('default' is
			// the default-output sentinel); legacy enumerateDevices hash
			// ids saved by older builds cannot narrow the loopback, so
			// they fall back to all outputs instead of arming a bogus id.
			const endpointId = m[2] === 'default' || m[2].startsWith('{') ? m[2] : null;
			stream = await captureSystemAudioStream(null, endpointId ? [endpointId] : undefined);
		}
		if (stale()) { for (const t of stream.getTracks()) t.stop(); return; }
		this.attachInputStream(trackId, stream);
	}

	private lastTxGainRecordedSignature: string | null = null;

	// Effective mic transmit gain of the visible chain (see
	// effectiveMicTxGainDb). Surfaced in the debug log section and
	// recorded on change so a green-but-inaudible state names its
	// minimized stage instead of staying silent.
	txGainBreakdown(): MicTxGainBreakdown {
		const valves = this.safetyValveState();
		const safety = valves['fixed-mono']?.muted === true || valves['bus']?.muted === true;
		// Processor-built publish graph never passes through the facade;
		// fall back to the profile configs it was built from.
		const configs = this.lastConfigs.length > 0 ? this.lastConfigs : loadStudioTrackConfigs();
		return micTxGainBreakdown(configs, VoiceSettings.getInputVolume(), safety);
	}

	txGainDb(): number {
		return this.txGainBreakdown().combinedDb;
	}

	applyConfigs(configs: Array<EngineTrackConfig>): void {
		this.lastConfigs = configs;
		getLiveStudioMixer()?.graph.applyConfigs(configs);
		this.syncPreviewMonitor(configs);
		this.syncInputStreamsToLiveGraph();
		const breakdown = this.txGainBreakdown();
		const txDb = breakdown.combinedDb;
		const signature = formatMicTxGainBreakdown(breakdown);
		if (signature !== this.lastTxGainRecordedSignature) {
			this.lastTxGainRecordedSignature = signature;
			recordDebugAction(
				`送信ゲイン実効 ${Number.isFinite(txDb) ? `${txDb.toFixed(1)}dB` : '無音'} (${signature})`,
			);
		}
		if (txDb < TX_GAIN_WARN_DB) {
			this.lastError =
				`送信音量が最小化されています（実効${Number.isFinite(txDb) ? `${txDb.toFixed(1)}dB` : '無音'}）: ` +
				'入力音量・固定フェーダー・Masterフェーダーを確認してください';
		} else if (this.lastError?.startsWith('送信音量が最小化')) {
			this.lastError = null;
		}
	}

	// Connection state per input track (debug/diagnostics; the panel
	// shows no unconnected warning, io build32).
	inputSourceState(trackId: string): InputSourceState {
		const cfg = this.lastConfigs.find((c) => c.id === trackId);
		// Fixed-mono source is proven by the single owner setting,
		// never by a stale profile copy (io build35 入力源未証明).
		const source =
			trackId === 'fixed-mono'
				? fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId())
				: ((cfg && this.desiredInputSources.get(cfg.kind)) ?? cfg?.inputSource ?? null);
		if (this.inputStreams.has(trackId)) {
			return {trackId, source, state: 'connected', reason: null};
		}
		// During a call the processor feeds fixed-mono directly.
		if (trackId === 'fixed-mono' && getLiveStudioMixer()?.mode === 'publish') {
			return {trackId, source, state: 'connected', reason: null};
		}
		return {
			trackId,
			source,
			state: 'unconnected',
			// ─ is an intentional unselected state, never a warning
			// (io build32: 追加入力未接続警告を除去).
			reason: source === '─' ? null : '入力ソースが未接続です',
		};
	}

	safetyValveState(): Record<string, SafetyValveTrackState> {
		return getLiveStudioMixer()?.graph.safetyValveState() ?? {};
	}

	// Facade-level subscription: the panel subscribes before any graph
	// exists and must keep receiving state across preview -> publish
	// graph swaps, so listeners live here and forwarding re-attaches
	// to whichever graph is live (attachSafetyForwarding).
	subscribeSafetyValve(
		listener: (state: Record<string, SafetyValveTrackState>) => void,
	): () => void {
		this.safetyListeners.add(listener);
		this.attachSafetyForwarding();
		return () => this.safetyListeners.delete(listener);
	}

	private attachSafetyForwarding(): void {
		this.safetyForwardUnsubscribe?.();
		this.safetyForwardUnsubscribe = null;
		const live = getLiveStudioMixer();
		if (!live) return;
		this.safetyForwardUnsubscribe = live.graph.subscribeSafetyValve((state) => {
			for (const listener of this.safetyListeners) listener(state);
		});
		const state = live.graph.safetyValveState();
		for (const listener of this.safetyListeners) listener(state);
	}

	manualResetSafetyValve(trackId: string): void {
		getLiveStudioMixer()?.graph.manualResetSafetyValve(trackId);
	}

	sampleRateStatus(): SampleRateStatus | null {
		return getLiveStudioMixer()?.graph.sampleRateStatus() ?? null;
	}

	// Profile persistence failure (plugin params / VST state / token):
	// recorded by updateStudioProfile, surfaced here so the panel warning
	// line shows it instead of edits silently vanishing.
	profileWriteError(): string | null {
		return lastStudioProfileWriteError;
	}

	// iGATE/iLIMIT worklet load failure: the insert is a passthrough
	// until a rebuild retries, and that state must be visible.
	get dynamicsWorkletError(): string | null {
		return getLiveStudioMixer()?.graph.dynamicsWorkletError ?? null;
	}

	refreshPluginParams(): void {
		if (lastStudioProfileWriteError) {
			this.lastError = lastStudioProfileWriteError;
		} else if (this.dynamicsWorkletError) {
			this.lastError = `内蔵プラグインDSPを読み込めません: ${this.dynamicsWorkletError}`;
		}
		getLiveStudioMixer()?.graph.refreshPluginParams();
	}

	vstInsertStatus(trackId: string, slotIndex: number): VstInsertStatus | null {
		return getLiveStudioMixer()?.graph.vstInsertStatus(trackId, slotIndex) ?? null;
	}

	retryVstInsert(trackId: string, slotIndex: number, clearState = false): void {
		getLiveStudioMixer()?.graph.retryVstInsert(trackId, slotIndex, clearState);
	}

	insertMetrics(trackId: string, slotIndex: number): {inputDb: number; outputDb: number; reductionDb: number} {
		return (
			getLiveStudioMixer()?.graph.insertMetrics(trackId, slotIndex) ?? {
				inputDb: -Infinity,
				outputDb: -Infinity,
				reductionDb: 0,
			}
		);
	}

	peakDbfs(trackId: string): number {
		return getLiveStudioMixer()?.graph.peakDbfs(trackId) ?? -Infinity;
	}

	peakDbfsStereo(trackId: string): {left: number; right: number} {
		return getLiveStudioMixer()?.graph.peakDbfsStereo(trackId) ?? {left: -Infinity, right: -Infinity};
	}

	// 送信/Discord送信が読む単一Master OUT。通話中はprocessorの
	// processedTrackがこのMaster OUTそのものである(別ストリームを作らない)。
	masterStream(): MediaStream | null {
		const live = getLiveStudioMixer();
		if (!live || live.mode !== 'preview' || !this.previewLease) return null;
		const dest = this.previewLease.context.createMediaStreamDestination();
		dest.channelCount = 2;
		dest.channelCountMode = 'explicit';
		dest.channelInterpretation = 'speakers';
		live.graph.masterOut.connect(dest);
		return dest.stream;
	}


	setExternalMasterConsumer(active: boolean): void {
		this.externalMasterConsumer = active;
		if (!active && this.previewUsers === 0) this.closePreview();
	}

	get externalMasterConsumerActive(): boolean {
		return this.externalMasterConsumer;
	}

	// Master OUT PCM tap for Discord voice: the exact single Master OUT
	// node the Fluxer publish path sends, framed as 20ms (960-frame)
	// interleaved Float32 stereo. No duplicate mix, no hidden gain.
	// Re-attaches across preview<->publish graph swaps by polling the
	// live graph identity; the tap itself is unity and inaudible
	// (zero-gain sink keeps the worklet rendering).
	async subscribeMasterPcm(listener: (frame: Float32Array) => void): Promise<() => void> {
		let stopped = false;
		let attachedGraph: StudioMixerGraph | null = null;
		let tap: AudioWorkletNode | null = null;
		let sink: GainNode | null = null;
		const detach = () => {
			if (attachedGraph && tap) {
				try { attachedGraph.masterOut.disconnect(tap); } catch { /* disposed */ }
			}
			tap?.disconnect();
			sink?.disconnect();
			tap = null;
			sink = null;
			attachedGraph = null;
		};
		let attaching = false;
		const attach = async () => {
			if (attaching) return;
			attaching = true;
			try {
			const live = getLiveStudioMixer();
			if (stopped || !live || live.graph === attachedGraph) return;
			detach();
			const ctx = live.graph.context;
			const processor = `
				class StudioMasterPcmTap extends AudioWorkletProcessor {
					constructor() { super(); this.buf = new Float32Array(960 * 2); this.fill = 0; }
					process(inputs) {
						const input = inputs[0];
						const left = input && input[0] ? input[0] : null;
						const right = input && input[1] ? input[1] : left;
						const frames = left ? left.length : 128;
						for (let i = 0; i < frames; i++) {
							this.buf[this.fill * 2] = left ? left[i] : 0;
							this.buf[this.fill * 2 + 1] = right ? right[i] : 0;
							this.fill++;
							if (this.fill === 960) {
								const out = this.buf.slice();
								this.port.postMessage(out, [out.buffer]);
								this.fill = 0;
							}
						}
						return true;
					}
				}
				registerProcessor('studio-master-pcm-tap', StudioMasterPcmTap);
			`;
			const url = URL.createObjectURL(new Blob([processor], {type: 'application/javascript'}));
			try {
				await ctx.audioWorklet.addModule(url);
			} catch {
				// Already registered on this context (re-attach).
			} finally {
				URL.revokeObjectURL(url);
			}
			if (stopped || getLiveStudioMixer()?.graph !== live.graph) return;
			tap = new AudioWorkletNode(ctx, 'studio-master-pcm-tap', {
				numberOfInputs: 1,
				numberOfOutputs: 1,
				outputChannelCount: [2],
			});
			tap.channelCount = 2;
			tap.channelCountMode = 'explicit';
			tap.channelInterpretation = 'speakers';
			tap.port.onmessage = (event: MessageEvent<Float32Array>) => {
				if (!stopped) listener(event.data);
			};
			sink = ctx.createGain();
			sink.gain.value = 0;
			live.graph.masterOut.connect(tap);
			tap.connect(sink);
			sink.connect(ctx.destination);
			attachedGraph = live.graph;
			} finally { attaching = false; }
		};
		await attach();
		const timer = window.setInterval(() => void attach(), 500);
		return () => {
			stopped = true;
			window.clearInterval(timer);
			detach();
		};
	}

	// Publish graph registered (call joined): destroy the preview so it
	// never stacks beside publish. Extra-stereo capture follows to the
	// publish graph; the preview mic stops (processor owns the call mic,
	// fixed-mono must not get two inputs).
	handlePublishRegistered(): void {
		this.attachSafetyForwarding();
		if (!this.previewGraph) return;
		this.syncInputStreamsToLiveGraph();
		this.closePreview(new Set(['extra-stereo']));
	}

	// Internal preview teardown (panel unmount only; not a user-facing
	// mixer enable/disable). During a call the publish graph keeps running.
	// keepTrackIds: input captures already re-pointed at the publish
	// graph stay alive under the same single owner.
	closePreview(keepTrackIds?: Set<string>): void {
		if (!this.previewGraph) return;
		// Discord voice is consuming Master OUT from this preview graph;
		// panel unmount (no keep set) must not tear it down mid-call.
		if (this.externalMasterConsumer && !keepTrackIds) return;
		for (const trackId of [...this.inputStreams.keys()]) {
			if (!keepTrackIds?.has(trackId)) this.stopInputStream(trackId);
		}
		if (this.previewMonitorConnected && this.previewDestination) {
			try {
				this.previewGraph.masterOut.disconnect(this.previewDestination);
			} catch { /* already disconnected */ }
			this.previewMonitorConnected = false;
		}
		this.previewDestination = null;
		this.previewUnregister?.();
		this.previewUnregister = null;
		this.previewGraph.dispose();
		this.previewGraph = null;
		// 共有入力contextはcloseしない(土台所有)。lease解放のみ。
		this.previewLease?.release();
		this.previewLease = null;
	}
}

export const studioEngine = new StudioEngineFacade();
