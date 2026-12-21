// SPDX-License-Identifier: AGPL-3.0-or-later
// studio2 実エンジン: WebAudio 48kHz。画面のチェーン順そのままに処理する。
// 固定モノラル/追加入力 -> 入力プリアンプ -> インサート(iEQ/iGATE/iCOMP/iLIMIT)
// -> フェーダー -> パン -> 出力プリアンプ -> ミュート -> Bus/Master -> Master OUT。
// Master OUT は単一タップ: 再生・送信(MediaStream)・Discord送信が同一ストリームを読む。

export interface EngineTrackConfig {
	id: string;
	kind: 'fixed-mono' | 'extra-stereo' | 'bus' | 'master';
	inputPreampPercent: number;
	outputPreampPercent: number;
	faderDb: number;
	pan: number; // -50..50
	muted: boolean;
	soloed: boolean;
	inserts: Array<{plugin: string; bypassed: boolean}>;
	sendToBusDb: number;
	sendToMasterDb: number;
}

export const dbToGain = (db: number): number => (db <= -60 ? 0 : 10 ** (db / 20));

// ソロ: いずれかがソロなら、ソロでない非Masterは無音。ミュートは常に優先。
export function effectiveAudible(tracks: Array<EngineTrackConfig>, track: EngineTrackConfig): boolean {
	if (track.muted) return false;
	if (track.kind === 'master') return true;
	const anySolo = tracks.some((t) => t.soloed && t.kind !== 'master');
	return !anySolo || track.soloed;
}

interface TrackNodes {
	input: GainNode;
	preamp: GainNode;
	insertIn: GainNode;
	insertOut: GainNode;
	fader: GainNode;
	panner: StereoPannerNode;
	outPreamp: GainNode;
	muteGain: GainNode;
	analyser: AnalyserNode;
	sendBus: GainNode;
	sendMaster: GainNode;
}

class StudioEngine {
	ctx: AudioContext | null = null;
	masterOut: GainNode | null = null;
	masterStreamDest: MediaStreamAudioDestinationNode | null = null;
	private nodes = new Map<string, TrackNodes>();
	private sources: Array<MediaStreamAudioSourceNode> = [];
	private streams: Array<MediaStream> = [];
	running = false;
	lastError: string | null = null;

	async start(configs: Array<EngineTrackConfig>): Promise<void> {
		if (this.running) return;
		this.lastError = null;
		const ctx = new AudioContext({sampleRate: 48000});
		this.ctx = ctx;
		// 単一Master OUTタップ
		this.masterOut = ctx.createGain();
		this.masterStreamDest = ctx.createMediaStreamDestination();
		this.masterOut.connect(ctx.destination);
		this.masterOut.connect(this.masterStreamDest);

		for (const cfg of configs) {
			const n: TrackNodes = {
				input: ctx.createGain(),
				preamp: ctx.createGain(),
				insertIn: ctx.createGain(),
				insertOut: ctx.createGain(),
				fader: ctx.createGain(),
				panner: ctx.createStereoPanner(),
				outPreamp: ctx.createGain(),
				muteGain: ctx.createGain(),
				analyser: ctx.createAnalyser(),
				sendBus: ctx.createGain(),
				sendMaster: ctx.createGain(),
			};
			n.analyser.fftSize = 2048;
			// 画面の順序そのまま
			n.input.connect(n.preamp).connect(n.insertIn);
			this.buildInserts(ctx, cfg, n.insertIn, n.insertOut);
			n.insertOut.connect(n.fader).connect(n.panner).connect(n.outPreamp).connect(n.muteGain);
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

		// 実入力: 固定=マイク(モノラル化はチャンネル数指定), 追加=アプリ/画面音声
		try {
			const mic = await navigator.mediaDevices.getUserMedia({
				audio: {channelCount: 1, sampleRate: 48000, echoCancellation: false, noiseSuppression: false},
			});
			this.streams.push(mic);
			const src = ctx.createMediaStreamSource(mic);
			this.sources.push(src);
			src.connect(this.nodes.get('fixed-mono')!.input);
		} catch (e) {
			this.lastError = `マイク取得失敗: ${e instanceof Error ? e.message : String(e)}`;
		}
		this.applyConfigs(configs);
		await ctx.resume();
		this.running = true;
	}

	// 追加入力へアプリ音声(画面共有の音声トラック)を接続する
	async connectAppAudio(): Promise<void> {
		if (!this.ctx) throw new Error('engine not started');
		const stream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: true});
		this.streams.push(stream);
		if (stream.getAudioTracks().length === 0) throw new Error('共有音声トラックがありません');
		const src = this.ctx.createMediaStreamSource(stream);
		this.sources.push(src);
		src.connect(this.nodes.get('extra-stereo')!.input);
	}

	private buildInserts(ctx: AudioContext, cfg: EngineTrackConfig, from: AudioNode, to: AudioNode): void {
		let prev: AudioNode = from;
		for (const slot of cfg.inserts) {
			if (slot.plugin === 'なし' || slot.bypassed) continue;
			const node = this.makePlugin(ctx, slot.plugin);
			if (!node) continue; // VST3はデスクトップ側ホストが担う(下記カタログ)
			prev.connect(node);
			prev = node;
		}
		prev.connect(to);
	}

	private makePlugin(ctx: AudioContext, plugin: string): AudioNode | null {
		switch (plugin) {
			case 'iEQ': {
				// 3セクション HP/ピーキング/LP
				const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 80;
				const pk = ctx.createBiquadFilter(); pk.type = 'peaking'; pk.frequency.value = 1000;
				const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 12000;
				hp.connect(pk).connect(lp);
				const wrap = ctx.createGain();
				wrap.connect(hp);
				// 入口=wrap, 出口=lp を1ノードとして扱うため Gain 経由で束ねる
				const out = ctx.createGain();
				lp.connect(out);
				(wrap as unknown as {__out: AudioNode}).__out = out;
				return wrap;
			}
			case 'iGATE': {
				const comp = ctx.createDynamicsCompressor();
				comp.threshold.value = -40; comp.ratio.value = 20; comp.knee.value = 0;
				comp.attack.value = 0.01; comp.release.value = 0.2;
				return comp;
			}
			case 'iCOMP': {
				const comp = ctx.createDynamicsCompressor();
				comp.threshold.value = -18; comp.ratio.value = 3; comp.knee.value = 18; // ソフトニー
				comp.attack.value = 0.01; comp.release.value = 0.2;
				return comp;
			}
			case 'iLIMIT': {
				const comp = ctx.createDynamicsCompressor();
				comp.threshold.value = -1; comp.ratio.value = 20; comp.knee.value = 0;
				comp.attack.value = 0.001; comp.release.value = 0.1;
				return comp;
			}
			default:
				return null;
		}
	}

	applyConfigs(configs: Array<EngineTrackConfig>): void {
		if (!this.ctx) return;
		for (const cfg of configs) {
			const n = this.nodes.get(cfg.id);
			if (!n) continue;
			n.preamp.gain.value = Math.min(200, Math.max(0, cfg.inputPreampPercent)) / 100;
			n.fader.gain.value = dbToGain(cfg.faderDb);
			n.panner.pan.value = Math.min(1, Math.max(-1, cfg.pan / 50));
			n.outPreamp.gain.value = Math.min(200, Math.max(0, cfg.outputPreampPercent)) / 100;
			n.muteGain.gain.value = effectiveAudible(configs, cfg) ? 1 : 0;
			n.sendBus.gain.value = dbToGain(cfg.sendToBusDb);
			n.sendMaster.gain.value = cfg.kind === 'master' ? 1 : dbToGain(cfg.sendToMasterDb);
		}
	}

	// メーター実測ピーク dBFS (無信号は -Infinity)
	peakDbfs(trackId: string): number {
		const n = this.nodes.get(trackId);
		if (!n || !this.running) return -Infinity;
		const buf = new Float32Array(n.analyser.fftSize);
		n.analyser.getFloatTimeDomainData(buf);
		let peak = 0;
		for (const v of buf) peak = Math.max(peak, Math.abs(v));
		return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
	}

	// 送信/Discord送信が読む単一Master OUTストリーム
	masterStream(): MediaStream | null {
		return this.masterStreamDest?.stream ?? null;
	}

	stop(): void {
		for (const s of this.streams) for (const t of s.getTracks()) t.stop();
		this.streams = [];
		this.sources = [];
		void this.ctx?.close();
		this.ctx = null;
		this.nodes.clear();
		this.running = false;
	}
}

export const studioEngine = new StudioEngine();
