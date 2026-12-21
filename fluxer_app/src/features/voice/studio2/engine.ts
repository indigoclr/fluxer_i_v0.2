// SPDX-License-Identifier: AGPL-3.0-or-later
// studio2 実エンジン: 画面のチェーン順そのままに処理するミキサーグラフ。
// 固定モノラル/追加入力 -> 入力プリアンプ -> インサート(iEQ/iGATE/iCOMP/iLIMIT)
// -> フェーダー -> パン -> 出力プリアンプ -> ミュート -> Bus/Master -> Master OUT。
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

export interface EngineTrackConfig {
	id: string;
	kind: 'fixed-mono' | 'extra-stereo' | 'bus' | 'master';
	inputPreampPercent: number;
	outputPreampPercent: number;
	faderDb: number;
	pan: number; // -50..50
	muted: boolean;
	soloed: boolean;
	soloSafe?: boolean;
	off?: boolean;
	monitor?: boolean;
	panLeft?: number;
	panRight?: number;
	inserts: Array<{plugin: string; bypassed: boolean; inactive?: boolean}>;
	sendToBusDb: number;
	sendToMasterDb: number;
	sendBypassBus?: boolean;
	sendBypassMaster?: boolean;
}

export const STUDIO_PROFILE_STORAGE_KEY = 'studio2-profile-v1';

export const dbToGain = (db: number): number => (db <= -60 ? 0 : 10 ** (db / 20));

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
	outputPreampPercent: 100,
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
	sendToBusDb: -60,
	sendToMasterDb: 0,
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
	const defaults = defaultStudioTrackConfigs();
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		if (!raw) return defaults;
		const parsed = JSON.parse(raw) as {tracks?: unknown};
		if (!Array.isArray(parsed.tracks)) return defaults;
		return defaults.map((fallback) => {
			const saved = (parsed.tracks as Array<Partial<EngineTrackConfig>>).find((t) => t.id === fallback.id);
			if (!saved) return fallback;
			return {
				...fallback,
				...saved,
				id: fallback.id,
				kind: fallback.kind,
				inserts: fallback.inserts.map((slot, i) => ({...slot, ...(saved.inserts?.[i] ?? {})})),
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
	if (mixerEnabled !== null) return mixerEnabled;
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		const parsed = raw ? (JSON.parse(raw) as {engineEnabled?: unknown}) : {};
		mixerEnabled = parsed.engineEnabled !== false;
	} catch {
		mixerEnabled = true;
	}
	return mixerEnabled;
}

export function setStudioMixerEnabled(enabled: boolean): void {
	mixerEnabled = enabled;
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		const profile = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
		profile.engineEnabled = enabled;
		window.localStorage.setItem(STUDIO_PROFILE_STORAGE_KEY, JSON.stringify(profile));
	} catch {
		// Storage unavailable: in-memory state still applies to the live graph.
	}
	for (const listener of enabledListeners) listener(enabled);
}

export function onStudioMixerEnabledChange(listener: (enabled: boolean) => void): () => void {
	enabledListeners.add(listener);
	return () => enabledListeners.delete(listener);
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
	outPreamp: GainNode;
	muteGain: GainNode;
	analyser: AnalyserNode;
	sendBus: GainNode;
	sendMaster: GainNode;
}

// 与えられたAudioContext(土台の単一入力context)内に構築するミキサーグラフ。
// contextの所有・closeは呼び出し側(processor lease / preview lease)が担う。
export class StudioMixerGraph {
	readonly masterOut: GainNode;
	private nodes = new Map<string, TrackNodes>();
	private insertSignature = '';

	constructor(
		private readonly ctx: AudioContext,
		configs: Array<EngineTrackConfig>,
	) {
		this.masterOut = ctx.createGain();
		this.masterOut.channelCount = 2;
		this.masterOut.channelCountMode = 'explicit';
		this.masterOut.channelInterpretation = 'speakers';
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
				outPreamp: ctx.createGain(),
				muteGain: ctx.createGain(),
				analyser: ctx.createAnalyser(),
				sendBus: ctx.createGain(),
				sendMaster: ctx.createGain(),
			};
			n.analyser.fftSize = 2048;
			if (cfg.kind === 'fixed-mono') {
				// 固定モノラル: 入口でモノラル化し、以降ステレオでLR同レベル
				n.input.channelCount = 1;
				n.input.channelCountMode = 'explicit';
				n.input.channelInterpretation = 'speakers';
			}
			// 画面の順序そのまま
			n.input.connect(n.preamp).connect(n.insertIn);
			n.insertOut.connect(n.fader).connect(n.splitter);
			n.splitter.connect(n.panLeftNode, 0);
			n.splitter.connect(n.panRightNode, 1);
			n.panLeftNode.connect(n.outPreamp);
			n.panRightNode.connect(n.outPreamp);
			n.outPreamp.connect(n.muteGain);
			n.muteGain.connect(n.analyser);
			n.muteGain.connect(n.sendBus);
			n.muteGain.connect(n.sendMaster);
			this.nodes.set(cfg.id, n);
		}
		const bus = this.nodes.get('bus');
		const master = this.nodes.get('master');
		if (!bus || !master) throw new Error('bus/master track missing');
		// センド配線: 各トラック -> Bus入力 / Master入力。Master -> Master OUT
		for (const cfg of configs) {
			const n = this.nodes.get(cfg.id)!;
			if (cfg.kind !== 'bus' && cfg.kind !== 'master') n.sendBus.connect(bus.input);
			if (cfg.kind !== 'master') n.sendMaster.connect(master.input);
		}
		master.sendMaster.disconnect();
		master.muteGain.connect(this.masterOut);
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

	private rebuildInserts(configs: Array<EngineTrackConfig>): void {
		for (const cfg of configs) {
			const n = this.nodes.get(cfg.id);
			if (!n) continue;
			n.insertIn.disconnect();
			for (const node of n.insertNodes) node.disconnect();
			n.insertNodes = [];
			let prev: AudioNode = n.insertIn;
			for (const slot of cfg.inserts) {
				if (cfg.off || slot.plugin === 'なし' || slot.bypassed || slot.inactive) continue;
				const built = this.makePlugin(slot.plugin);
				if (!built) continue; // VST3はデスクトップ側ホストが担う
				prev.connect(built.input);
				prev = built.output;
				n.insertNodes.push(built.input, built.output);
			}
			prev.connect(n.insertOut);
		}
		this.insertSignature = JSON.stringify(configs.map((c) => c.inserts));
	}

	private makePlugin(plugin: string): {input: AudioNode; output: AudioNode} | null {
		const ctx = this.ctx;
		switch (plugin) {
			case 'iEQ': {
				// 3セクション HP/ピーキング/LP
				const hp = ctx.createBiquadFilter();
				hp.type = 'highpass';
				hp.frequency.value = 80;
				const pk = ctx.createBiquadFilter();
				pk.type = 'peaking';
				pk.frequency.value = 1000;
				const lp = ctx.createBiquadFilter();
				lp.type = 'lowpass';
				lp.frequency.value = 12000;
				hp.connect(pk).connect(lp);
				return {input: hp, output: lp};
			}
			case 'iGATE': {
				const comp = ctx.createDynamicsCompressor();
				comp.threshold.value = -40;
				comp.ratio.value = 20;
				comp.knee.value = 0;
				comp.attack.value = 0.01;
				comp.release.value = 0.2;
				return {input: comp, output: comp};
			}
			case 'iCOMP': {
				const comp = ctx.createDynamicsCompressor();
				comp.threshold.value = -18;
				comp.ratio.value = 3;
				comp.knee.value = 18; // ソフトニー
				comp.attack.value = 0.01;
				comp.release.value = 0.2;
				return {input: comp, output: comp};
			}
			case 'iLIMIT': {
				const comp = ctx.createDynamicsCompressor();
				comp.threshold.value = -1;
				comp.ratio.value = 20;
				comp.knee.value = 0;
				comp.attack.value = 0.001;
				comp.release.value = 0.1;
				return {input: comp, output: comp};
			}
			default:
				return null;
		}
	}

	applyConfigs(configs: Array<EngineTrackConfig>): void {
		if (JSON.stringify(configs.map((c) => c.inserts)) !== this.insertSignature) {
			this.rebuildInserts(configs);
		}
		for (const cfg of configs) {
			const n = this.nodes.get(cfg.id);
			if (!n) continue;
			n.preamp.gain.value = Math.min(200, Math.max(0, cfg.inputPreampPercent)) / 100;
			n.fader.gain.value = dbToGain(cfg.faderDb);
			const dual = cfg.kind === 'extra-stereo' || cfg.kind === 'bus';
			n.panLeftNode.pan.value = Math.min(1, Math.max(-1, (dual ? (cfg.panLeft ?? -50) : cfg.pan) / 50));
			n.panRightNode.pan.value = Math.min(1, Math.max(-1, (dual ? (cfg.panRight ?? 50) : cfg.pan) / 50));
			n.outPreamp.gain.value = Math.min(200, Math.max(0, cfg.outputPreampPercent)) / 100;
			n.muteGain.gain.value = effectiveAudible(configs, cfg) ? 1 : 0;
			n.sendBus.gain.value = cfg.sendBypassBus ? 0 : dbToGain(cfg.sendToBusDb);
			n.sendMaster.gain.value = cfg.kind === 'master' ? 1 : cfg.sendBypassMaster ? 0 : dbToGain(cfg.sendToMasterDb);
		}
	}

	// メーター実測ピーク dBFS (無信号は -Infinity)
	peakDbfs(trackId: string): number {
		const n = this.nodes.get(trackId);
		if (!n) return -Infinity;
		const buf = new Float32Array(n.analyser.fftSize);
		n.analyser.getFloatTimeDomainData(buf);
		let peak = 0;
		for (const v of buf) peak = Math.max(peak, Math.abs(v));
		return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
	}

	dispose(): void {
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
				n.outPreamp,
				n.muteGain,
				n.analyser,
				n.sendBus,
				n.sendMaster,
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

	applyConfigs(configs: Array<EngineTrackConfig>): void {
		getLiveStudioMixer()?.graph.applyConfigs(configs);
	}

	peakDbfs(trackId: string): number {
		return getLiveStudioMixer()?.graph.peakDbfs(trackId) ?? -Infinity;
	}

	// 送信/Discord送信が読む単一Master OUT。通話中はprocessorの
	// processedTrackがこのMaster OUTそのものである(別ストリームを作らない)。
	masterStream(): MediaStream | null {
		const live = getLiveStudioMixer();
		if (!live || live.mode !== 'preview' || !this.previewLease) return null;
		const dest = this.previewLease.context.createMediaStreamDestination();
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
