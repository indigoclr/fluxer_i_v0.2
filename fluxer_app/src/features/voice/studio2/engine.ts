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
// - エンジン停止時: processor側バイパスで直接マイクのみが送られ、
//   Masterとマイクの二重送信は起きない。

import {
	acquireVoiceInputContext,
	type VoiceInputContextLease,
} from '@app/features/voice/engine/VoiceInputAudioContext';
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';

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
}

export const STUDIO_PROFILE_STORAGE_KEY = 'studio2-profile-v1';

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
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		if (!raw) return defaults;
		const parsed = JSON.parse(raw) as {tracks?: unknown};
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

// ---- 有効/バイパス状態(プロファイル永続、既定有効=単一Master送信) ----
let mixerEnabled: boolean | null = null;
const enabledListeners = new Set<(enabled: boolean) => void>();

export function isStudioMixerEnabled(): boolean {
	// Session-only, default ON every launch: a persisted "stopped" flag
	// silently bypassed the whole mixer on the next call while the UI
	// still showed the strip chain (screen != signal). Stopping is an
	// explicit in-session action only.
	if (mixerEnabled === null) mixerEnabled = true;
	return mixerEnabled;
}

export function setStudioMixerEnabled(enabled: boolean): void {
	mixerEnabled = enabled;
	for (const listener of enabledListeners) listener(enabled);
}

export function onStudioMixerEnabledChange(listener: (enabled: boolean) => void): () => void {
	enabledListeners.add(listener);
	return () => enabledListeners.delete(listener);
}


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
			if (cfg.kind !== 'master') n.muteGain.connect(master.input); // direct unity route, no per-track Master gain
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
		try {
			const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
			const parsed = raw ? (JSON.parse(raw) as {pluginParams?: Record<string, number>}) : {};
			return parsed.pluginParams ?? {};
		} catch {
			return {};
		}
	}

	refreshPluginParams(): void {
		this.rebuildInserts(this.lastConfigs);
	}

	private rebuildInserts(configs: Array<EngineTrackConfig>): void {
		this.lastConfigs = configs;
		const params = this.pluginParams();
		for (const cfg of configs) {
			const n = this.nodes.get(cfg.id);
			if (!n) continue;
			n.insertIn.disconnect();
			for (const node of n.insertNodes) node.disconnect();
			n.insertNodes = [];
			let prev: AudioNode = n.insertIn;
			for (const [slotIndex, slot] of cfg.inserts.entries()) {
				if (cfg.off || slot.plugin === 'なし' || slot.inactive) continue;
				if (slot.plugin.startsWith('VST3')) {
					const vstNode = this.vstInsertNode(cfg, slotIndex, slot);
					if (!vstNode) continue;
					if (cfg.kind === 'fixed-mono') pinMono(vstNode);
					else pinStereo(vstNode);
					prev.connect(vstNode);
					prev = vstNode;
					n.insertNodes.push(vstNode);
					continue;
				}
				if (slot.bypassed) continue;
				const built = this.makePlugin(slot.plugin, (id, def) => params[`${cfg.id}.${slotIndex}.${slot.plugin}.${id}`] ?? def);
				if (!built) continue;
				if (cfg.kind === 'fixed-mono') {
					pinMono(built.input);
					pinMono(built.output);
				} else {
					pinStereo(built.input);
					pinStereo(built.output);
				}
				prev.connect(built.input);
				prev = built.output;
				n.insertNodes.push(built.input, built.output);
			}
			prev.connect(n.insertOut);
		}
		this.pruneVstInserts(configs);
		this.insertSignature = JSON.stringify([configs.map((c) => c.inserts), params]);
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
				const data = event.data as {type: string; channels: number; buffer: ArrayBuffer};
				if (data.type !== 'block') return;
				if (runtime.instanceId === null || runtime.status === 'error') {
					worklet.port.postMessage({type: 'processed', buffer: data.buffer}, [data.buffer]);
					return;
				}
				api
					.vstProcess!({instanceId: runtime.instanceId, channels: data.channels, buffer: data.buffer})
					.then((processed) => worklet.port.postMessage({type: 'processed', buffer: processed}, [processed]))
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
			// reassigning/relaunching restores the same sound.
			void (async () => {
				try {
					const state = await api.vstGetState?.({instanceId});
					if (state && (state.componentState || state.controllerState)) {
						const [trackId, slotText] = key.split('.');
						const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
						const profile = raw ? (JSON.parse(raw) as {tracks?: Array<{id: string; inserts?: Array<Record<string, unknown>>}>}) : {};
						const track = profile.tracks?.find((t) => t.id === trackId);
						const slot = track?.inserts?.[Number(slotText)];
						if (slot && typeof slot.plugin === 'string' && slot.plugin.startsWith('VST3')) {
							slot.vstState = state;
							window.localStorage.setItem(STUDIO_PROFILE_STORAGE_KEY, JSON.stringify(profile));
						}
					}
				} catch {
					// State save is best-effort; disposal still proceeds.
				}
				void api.vstDispose?.({instanceId});
			})();
		}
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
			latencyMs: (1024 + runtime.latencySamples) / 48,
			hasEditor: runtime.hasEditor,
		};
	}

	private makePlugin(
		plugin: string,
		param: (id: string, def: number) => number = (_id, def) => def,
	): {input: AudioNode; output: AudioNode} | null {
		const ctx = this.ctx;
		switch (plugin) {
			case 'iEQ': {
				// 3セクション HP/ピーキング/LP、周波数とゲインは編集値そのまま
				const hp = ctx.createBiquadFilter();
				hp.type = 'highpass';
				hp.frequency.value = param('s1freq', 100);
				hp.gain.value = param('s1gain', 0);
				const pk = ctx.createBiquadFilter();
				pk.type = 'peaking';
				pk.frequency.value = param('s2freq', 1000);
				pk.gain.value = param('s2gain', 0);
				const lp = ctx.createBiquadFilter();
				lp.type = 'lowpass';
				lp.frequency.value = param('s3freq', 8000);
				lp.gain.value = param('s3gain', 0);
				hp.connect(pk).connect(lp);
				return {input: hp, output: lp};
			}
			case 'iGATE': {
				const comp = ctx.createDynamicsCompressor();
				comp.threshold.value = param('threshold', -40);
				comp.ratio.value = 20;
				comp.knee.value = 0;
				comp.attack.value = param('attack', 10) / 1000;
				comp.release.value = param('release', 200) / 1000;
				return {input: comp, output: comp};
			}
			case 'iCOMP': {
				const comp = ctx.createDynamicsCompressor();
				comp.threshold.value = param('threshold', -18);
				comp.ratio.value = param('ratio', 3);
				comp.knee.value = 18; // ソフトニー
				comp.attack.value = param('attack', 10) / 1000;
				comp.release.value = param('release', 200) / 1000;
				const makeup = ctx.createGain();
				makeup.gain.value = dbToGain(param('makeup', 0));
				comp.connect(makeup);
				return {input: comp, output: makeup};
			}
			case 'iLIMIT': {
				const drive = ctx.createGain();
				drive.gain.value = dbToGain(param('gain', 0));
				const comp = ctx.createDynamicsCompressor();
				comp.threshold.value = param('ceiling', -1);
				comp.ratio.value = 20;
				comp.knee.value = 0;
				comp.attack.value = param('attack', 1) / 1000;
				comp.release.value = param('release', 100) / 1000;
				drive.connect(comp);
				return {input: drive, output: comp};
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
// 通話中(publishグラフ稼働中)は別捕捉せず有効/バイパス切替のみ。
// 通話外は同じ入力context leaseでプレビューグラフを構築する。
class StudioEngineFacade {
	private previewLease: VoiceInputContextLease | null = null;
	private previewGraph: StudioMixerGraph | null = null;
	private previewUnregister: (() => void) | null = null;
	private streams: Array<MediaStream> = [];
	lastError: string | null = null;

	get running(): boolean {
		return isStudioMixerEnabled() && getLiveStudioMixer() !== null;
	}

	get mode(): StudioMixerMode | null {
		return getLiveStudioMixer()?.mode ?? null;
	}

	async start(configs: Array<EngineTrackConfig>): Promise<void> {
		this.lastError = null;
		setStudioMixerEnabled(true);
		const live = getLiveStudioMixer();
		if (live) {
			// 通話中: Master OUTは既にpublish経路内。別捕捉・別contextは作らない。
			live.graph.applyConfigs(configs);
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
		await ctx.resume();
	}

	// 追加入力へアプリ音声(画面共有の音声トラック)を接続する
	async connectAppAudio(): Promise<void> {
		const live = getLiveStudioMixer();
		if (!live) throw new Error('engine not started');
		const stream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: true});
		if (stream.getAudioTracks().length === 0) {
			for (const t of stream.getTracks()) t.stop();
			throw new Error('共有音声トラックがありません');
		}
		this.streams.push(stream);
		live.graph.context.createMediaStreamSource(stream).connect(live.graph.inputNode('extra-stereo'));
	}

	// IN selector device wiring: device:audioinput:<id> captures that input
	// into the track; device:audiooutput:<id> (extra track) captures system
	// output via the display-media loopback picker. App-audio label keeps
	// the existing connectAppAudio path.
	async connectInputDevice(kind: EngineTrackConfig['kind'], source: string): Promise<void> {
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
			stream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: true});
			if (stream.getAudioTracks().length === 0) {
				for (const t of stream.getTracks()) t.stop();
				throw new Error('出力ループバック音声トラックがありません');
			}
		}
		this.streams.push(stream);
		live.graph.context.createMediaStreamSource(stream).connect(live.graph.inputNode(trackId));
	}

	applyConfigs(configs: Array<EngineTrackConfig>): void {
		getLiveStudioMixer()?.graph.applyConfigs(configs);
	}

	refreshPluginParams(): void {
		getLiveStudioMixer()?.graph.refreshPluginParams();
	}

	vstInsertStatus(trackId: string, slotIndex: number): VstInsertStatus | null {
		return getLiveStudioMixer()?.graph.vstInsertStatus(trackId, slotIndex) ?? null;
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

	stop(): void {
		setStudioMixerEnabled(false);
		// 通話中はprocessor側バイパスへ切り替わるだけ(publishは単一のまま)。
		if (!this.previewGraph) return;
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
