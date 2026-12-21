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
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {captureAppAudioStream, captureSystemAudioStream} from '@app/features/voice/utils/AppAudioCapture';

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
// another surface's keys. A corrupt profile is never overwritten blindly:
// update refuses and reports false instead of erasing the saved token.
export type StudioProfile = Record<string, unknown>;
export function loadStudioProfile(): StudioProfile {
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as StudioProfile) : {};
	} catch {
		return {};
	}
}
export function updateStudioProfile(mutator: (profile: StudioProfile) => void): boolean {
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		let profile: StudioProfile = {};
		if (raw) {
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
			profile = parsed as StudioProfile;
		}
		mutator(profile);
		window.localStorage.setItem(STUDIO_PROFILE_STORAGE_KEY, JSON.stringify(profile));
		return true;
	} catch {
		return false;
	}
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
					const g = panChannelGains(args.monoPan);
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
	return kind === 'fixed-mono' ? clamp(inputVolume) : clamp(saved);
}
export function stripMicPreampForSave<T extends {id: string; inputPreampPercent?: number}>(
	tracks: Array<T>,
): Array<Omit<T, 'inputPreampPercent'> | T> {
	return tracks.map((t) => {
		if (t.id !== 'fixed-mono') return t;
		const {inputPreampPercent, ...rest} = t;
		return rest;
	});
}
// [mic-preamp-pure:end]

// ソロ: いずれかがソロなら、ソロでない非Masterは無音。ミュートは常に優先。
export function effectiveAudible(tracks: Array<EngineTrackConfig>, track: EngineTrackConfig): boolean {
	if (track.off) return false;
	if (track.muted) return false;
	if (track.kind === 'master') return true;
	const anySolo = tracks.some((t) => t.soloed && !t.off && t.kind !== 'master');
	return !anySolo || track.soloed || track.soloSafe === true || track.monitor === true;
}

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
	inputSource: kind === 'fixed-mono' ? 'マイク（モノラル）' : kind === 'extra-stereo' ? 'アプリ音声（ステレオ）' : kind === 'bus' ? 'センド受信' : 'ミックスバス',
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

// パネルと同一プロファイル(localStorage)から設定を読む。無ければ既定(unity)。
export function loadStudioTrackConfigs(): Array<EngineTrackConfig> {
	const defaults = defaultStudioTrackConfigs().map((t) => ({
		...t,
		inputPreampPercent: resolveMicPreampPercent(t.kind, t.inputPreampPercent, VoiceSettings.getInputVolume()),
	}));
	try {
		const parsed = loadStudioProfile() as {tracks?: unknown};
		if (!Array.isArray(parsed.tracks)) return defaults;
		return defaults.map((fallback) => {
			const saved = (parsed.tracks as Array<Partial<EngineTrackConfig>>).find((t) => t.id === fallback.id);
			if (!saved) return fallback;
			// Only current-shape keys survive; removed legacy keys are dropped.
			const savedClean = Object.fromEntries(
				Object.entries(saved).filter(([key]) => key in fallback),
			) as Partial<EngineTrackConfig>;
			return {
				...fallback,
				...savedClean,
				id: fallback.id,
				kind: fallback.kind,
				inputPreampPercent: resolveMicPreampPercent(fallback.kind, saved.inputPreampPercent, VoiceSettings.getInputVolume()),
				inserts: fallback.inserts.map((slot, i) => ({...slot, ...(saved.inserts?.[i] ?? {})})),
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

// 与えられたAudioContext(土台の単一入力context)内に構築するミキサーグラフ。
// contextの所有・closeは呼び出し側(processor lease / preview lease)が担う。
export class StudioMixerGraph {
	readonly masterOut: GainNode;
	private nodes = new Map<string, TrackNodes>();
	private insertSignature = '';
	private lastConfigs: Array<EngineTrackConfig> = [];
	private vstInserts = new Map<string, VstInsertRuntime>();
	private insertMetricNodes = new Map<string, {input: AnalyserNode; output: AnalyserNode; reduction: () => number}>();
	private insertParamUpdaters = new Map<string, (param: (id: string, def: number) => number) => void>();
	private directRoute = new Map<string, 'master' | 'bus' | 'none'>();
	private vstWorkletReady: Promise<boolean> | null = null;
	private busInput: GainNode | null = null;

	constructor(
		private readonly ctx: AudioContext,
		configs: Array<EngineTrackConfig>,
	) {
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
			// 画面の順序そのまま
			n.input.connect(n.preamp).connect(n.insertIn);
			n.insertOut.connect(n.fader).connect(n.splitter);
			n.splitter.connect(n.panLeftNode, 0);
			n.splitter.connect(n.panRightNode, 1);
			n.panLeftNode.connect(n.muteGain);
			n.panRightNode.connect(n.muteGain);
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
		this.rebuildInserts(configs);
		this.applyConfigs(configs);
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
		const parsed = loadStudioProfile() as {pluginParams?: Record<string, number>};
		return parsed.pluginParams ?? {};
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
					built = this.makePlugin(slot.plugin, (id, def) => params[`${cfg.id}.${slotIndex}.${slot.plugin}.${id}`] ?? def);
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
					.catch(() => false);
			}
			if (!(await this.vstWorkletReady)) throw new Error('VST用オーディオブリッジを読み込めません');
			const info = await api.vstInstantiate({
				path: slot.vstPath!,
				classId: slot.vstClassId!,
				channels: runtime.channels,
				sampleRate: this.ctx.sampleRate,
				componentState: slot.vstState?.componentState ?? null,
				controllerState: slot.vstState?.controllerState ?? null,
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
			worklet.port.onmessage = (event: MessageEvent) => {
				const data = event.data as {type: string; seq?: number; channels: number; buffer: ArrayBuffer};
				if (data.type !== 'block') return;
				const seq = data.seq ?? 0;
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
					})
					.catch((error: unknown) => {
						runtime.status = 'error';
						runtime.error = error instanceof Error ? error.message : String(error);
						worklet.port.postMessage({type: 'bypass', value: true});
					});
			};
			runtime.worklet = worklet;
			worklet.port.postMessage({type: 'bypass', value: runtime.bypassed});
			// Swap the placeholder gain for the worklet in the live chain.
			const placeholder = runtime.node;
			runtime.node = worklet;
			this.rebuildInserts(this.lastConfigs);
			placeholder.disconnect();
			runtime.status = 'running';
		} catch (error) {
			runtime.status = 'error';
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
	retryVstInsert(trackId: string, slotIndex: number): void {
		const key = `${trackId}.${slotIndex}`;
		const runtime = this.vstInserts.get(key);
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

	private makePlugin(
		plugin: string,
		param: (id: string, def: number) => number = (_id, def) => def,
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
				const input = ctx.createGain();
				const comp = ctx.createDynamicsCompressor();
				comp.ratio.value = 20;
				const floor = ctx.createGain();
				const output = ctx.createGain();
				input.connect(comp); comp.connect(output);
				input.connect(floor); floor.connect(output);
				const apply = (param: (id: string, def: number) => number) => {
					input.gain.value = dbToGain(param('inputGain', 0)) * (param('polarity', 0) >= 1 ? -1 : 1);
					comp.threshold.value = param('threshold', -40);
					comp.knee.value = Math.min(40, Math.max(0, param('knee', 0)));
					comp.attack.value = param('attack', 10) / 1000;
					comp.release.value = param('release', 200) / 1000;
					const rangeDb = param('range', -100);
					floor.gain.value = rangeDb <= -100 ? 0 : dbToGain(rangeDb);
					output.gain.value = dbToGain(param('outputGain', 0));
				};
				apply(param);
				return {input, output, reduction: () => comp.reduction, update: apply};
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
					comp.attack.value = param('attack', 10) / 1000;
					comp.release.value = param('release', 200) / 1000;
					makeup.gain.value = dbToGain(param('makeup', 0));
					output.gain.value = dbToGain(param('outputGain', 0));
				};
				apply(param);
				return {input, output, reduction: () => comp.reduction, update: apply};
			}
			case 'iLIMIT': {
				const input = ctx.createGain();
				const drive = ctx.createGain();
				const comp = ctx.createDynamicsCompressor();
				comp.ratio.value = 20;
				const output = ctx.createGain();
				input.connect(drive); drive.connect(comp); comp.connect(output);
				const apply = (param: (id: string, def: number) => number) => {
					input.gain.value = dbToGain(param('inputGain', 0)) * (param('polarity', 0) >= 1 ? -1 : 1);
					const gainDb = param('gain', 0);
					drive.gain.value = gainDb <= -60 ? 0 : dbToGain(gainDb);
					comp.threshold.value = param('ceiling', -1);
					comp.knee.value = Math.min(40, Math.max(0, param('knee', 0)));
					comp.attack.value = Math.max(0.01, param('attack', 1)) / 1000;
					comp.release.value = param('release', 100) / 1000;
					output.gain.value = dbToGain(param('outputGain', 0));
				};
				apply(param);
				return {input, output, reduction: () => comp.reduction, update: apply};
			}
			default:
				return null;
		}
	}

	applyConfigs(configs: Array<EngineTrackConfig>): void {
		if (JSON.stringify([configs.map((c) => c.inserts), this.pluginParams()]) !== this.insertSignature) {
			this.rebuildInserts(configs);
		}
		for (const cfg of configs) {
			const n = this.nodes.get(cfg.id);
			if (!n) continue;
			n.preamp.gain.value =
				Math.min(200, Math.max(0, cfg.kind === 'fixed-mono' ? VoiceSettings.getInputVolume() : cfg.inputPreampPercent)) / 100;
			n.fader.gain.value = dbToGain(cfg.faderDb);
			const dual = cfg.kind === 'extra-stereo' || cfg.kind === 'bus' || cfg.kind === 'master';
			n.panLeftNode.pan.value = Math.min(1, Math.max(-1, (dual ? (cfg.panLeft ?? -50) : cfg.pan) / 50));
			n.panRightNode.pan.value = Math.min(1, Math.max(-1, (dual ? (cfg.panRight ?? 50) : cfg.pan) / 50));
			n.muteGain.gain.value = effectiveAudible(configs, cfg) ? 1 : 0;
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
					if (node.tap) node.tap.disconnect(node.gain);
					if (desiredTap) desiredTap.connect(node.gain);
					node.tap = desiredTap;
				}
				const destWanted = tapPoint !== null && this.busInput !== null;
				if (destWanted !== node.destConnected && this.busInput) {
					if (destWanted) node.panner.connect(this.busInput);
					else node.panner.disconnect(this.busInput);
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
	return () => {
		if (liveGraph === graph) {
			liveGraph = null;
			liveMode = null;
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
class StudioEngineFacade {
	private previewLease: VoiceInputContextLease | null = null;
	private previewGraph: StudioMixerGraph | null = null;
	private previewUnregister: (() => void) | null = null;
	private streams: Array<MediaStream> = [];
	private inputStreams = new Map<string, {stream: MediaStream; source: MediaStreamAudioSourceNode; attachedGraph: StudioMixerGraph}>();
	private desiredInputSources = new Map<string, string>();
	lastError: string | null = null;

	get running(): boolean {
		return getLiveStudioMixer() !== null;
	}

	get mode(): StudioMixerMode | null {
		return getLiveStudioMixer()?.mode ?? null;
	}

	async ensurePreview(configs: Array<EngineTrackConfig>): Promise<void> {
		this.lastError = null;
		const live = getLiveStudioMixer();
		if (live) {
			// 通話中: Master OUTは既にpublish経路内。別捕捉・別contextは作らない。
			live.graph.applyConfigs(configs);
			this.syncInputStreamsToLiveGraph();
			return;
		}
		const lease = acquireVoiceInputContext();
		if (!lease) throw new Error('音声入力AudioContextを取得できません');
		this.previewLease = lease;
		const ctx = lease.context;
		const graph = new StudioMixerGraph(ctx, configs);
		this.previewGraph = graph;
		this.previewUnregister = registerLiveStudioMixer(graph, 'preview');
		// プレビュー再生(モニター)と送信タップは同一Master OUT
		graph.masterOut.connect(ctx.destination);
		try {
			const mic = await navigator.mediaDevices.getUserMedia({
				audio: {channelCount: 1, sampleRate: 48000, echoCancellation: false, noiseSuppression: false, autoGainControl: false},
			});
			this.streams.push(mic);
			ctx.createMediaStreamSource(mic).connect(graph.inputNode('fixed-mono'));
		} catch (e) {
			this.lastError = `マイク取得失敗: ${e instanceof Error ? e.message : String(e)}`;
		}
		for (const cfg of configs) {
			const desired = this.desiredInputSources.get(cfg.kind) ?? cfg.inputSource;
			if (desired && desired.startsWith('device:')) {
				void this.connectInputDevice(cfg.kind, desired).catch((e: unknown) => {
					this.lastError = `入力デバイス接続失敗: ${e instanceof Error ? e.message : String(e)}`;
				});
			}
		}
		this.syncInputStreamsToLiveGraph();
		await ctx.resume();
	}

	// 追加入力へアプリ音声(画面共有の音声トラック)を接続する
	private stopInputStream(trackId: string): void {
		const existing = this.inputStreams.get(trackId);
		if (!existing) return;
		try { existing.source.disconnect(); } catch { /* already disconnected */ }
		for (const t of existing.stream.getTracks()) t.stop();
		this.inputStreams.delete(trackId);
	}

	private attachInputStream(trackId: string, stream: MediaStream): void {
		const live = getLiveStudioMixer();
		if (!live) { for (const t of stream.getTracks()) t.stop(); return; }
		// Switching devices replaces the old capture instead of stacking it.
		this.stopInputStream(trackId);
		// Never stop the video track of an app/system capture here: the
		// native-audio bridge cleanup is patched onto its stop/ended and
		// would kill the substituted audio track. It stays alive disabled
		// (AppAudioCapture) until stopInputStream ends the whole capture.
		const source = live.graph.context.createMediaStreamSource(stream);
		source.connect(live.graph.inputNode(trackId));
		this.inputStreams.set(trackId, {stream, source, attachedGraph: live.graph});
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
		try {
			const stream = await captureAppAudioStream(sourceId);
			this.attachInputStream('extra-stereo', stream);
			this.lastError = null;
		} catch (e) {
			this.lastError = `アプリ音声接続失敗: ${e instanceof Error ? e.message : String(e)}`;
			throw e;
		}
	}

	// IN selector device wiring: device:audioinput:<id> captures that input
	// into the track; device:audiooutput:<id> (extra track) captures system
	// output via the display-media loopback picker. App-audio label keeps
	// the existing connectAppAudio path.
	async connectInputDevice(kind: EngineTrackConfig['kind'], source: string): Promise<void> {
		// Remember the selection even before a graph exists; ensurePreview
		// reapplies it when the graph is built.
		this.desiredInputSources.set(kind, source);
		const live = getLiveStudioMixer();
		if (!live) return;
		if (source === 'アプリ音声（ステレオ）') return this.connectAppAudio();
		const m = /^device:(audioinput|audiooutput):(.+)$/.exec(source);
		if (!m) return;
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
			// AppAudioCapture. The enumerateDevices audiooutput id is not a
			// WASAPI endpoint id, so it cannot narrow the loopback; the
			// armed capture follows the system output routing.
			stream = await captureSystemAudioStream();
		}
		this.attachInputStream(trackId, stream);
	}

	applyConfigs(configs: Array<EngineTrackConfig>): void {
		getLiveStudioMixer()?.graph.applyConfigs(configs);
		this.syncInputStreamsToLiveGraph();
	}

	refreshPluginParams(): void {
		getLiveStudioMixer()?.graph.refreshPluginParams();
	}

	vstInsertStatus(trackId: string, slotIndex: number): VstInsertStatus | null {
		return getLiveStudioMixer()?.graph.vstInsertStatus(trackId, slotIndex) ?? null;
	}

	retryVstInsert(trackId: string, slotIndex: number): void {
		getLiveStudioMixer()?.graph.retryVstInsert(trackId, slotIndex);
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

	// Internal preview teardown (panel unmount only; not a user-facing
	// mixer enable/disable). During a call the publish graph keeps running.
	closePreview(): void {
		if (!this.previewGraph) return;
		for (const trackId of [...this.inputStreams.keys()]) this.stopInputStream(trackId);
		for (const s of this.streams) for (const t of s.getTracks()) t.stop();
		this.streams = [];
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
