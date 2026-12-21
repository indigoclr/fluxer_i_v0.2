// SPDX-License-Identifier: AGPL-3.0-or-later

import {Logger} from '@app/features/platform/utils/AppLogger';
import {
	acquireVoiceInputSource,
	type VoiceInputContextLease,
} from '@app/features/voice/engine/VoiceInputAudioContext';
import {loadStudioTrackConfigs, registerLiveStudioMixer, StudioMixerGraph} from '@app/features/voice/studio2/engine';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {inputVoiceVolumePercentToGain} from '@app/features/voice/utils/VoiceVolumeUtils';
import type {ProcessorOptions, Track, TrackProcessor} from 'livekit-client';

const logger = new Logger('VoiceInputProcessor');
const VOLUME_TIME_CONSTANT = 0.01;
const CONTEXT_STALL_TIMEOUT_MS = 3000;

export type VoiceInputChannelCount = 1 | 2;

export interface VoiceInputConfig {
	inputVolumePercent: number;
}

function resolveVoiceInputConfig(): VoiceInputConfig {
	return {
		inputVolumePercent: VoiceSettings.getInputVolume(),
	};
}



export class VoiceInputGraph {
	readonly output: AudioNode;
	private sourceTrack: MediaStreamTrack | null = null;
	private source: MediaStreamAudioSourceNode | null = null;
	private readonly inputMix: GainNode;
	private readonly volume: GainNode;
	// When the mixer owns mic gain (fixed-mono preamp = inputVolume),
	// this graph's volume stage is unity so the value applies once.
	private mixerOwnsInputVolume = false;
	private disposed = false;

	constructor(
		readonly context: AudioContext,
		private readonly channelCount: VoiceInputChannelCount,
		private readonly resolveConfig: () => VoiceInputConfig,
	) {
		this.inputMix = context.createGain();
		this.inputMix.channelCount = channelCount;
		this.inputMix.channelCountMode = 'explicit';
		this.inputMix.channelInterpretation = 'speakers';
		this.volume = context.createGain();
		// 画面チェーン=実信号: source -> inputMix -> volume -> fixed-mono。
		// VADゲート・ソフトクリップ等の画面に無い段は存在しない。
		this.inputMix.connect(this.volume);
		this.output = this.volume;
		const config = resolveConfig();
		this.volume.gain.value = inputVoiceVolumePercentToGain(config.inputVolumePercent);
	}

	setSource(track: MediaStreamTrack): void {
		this.replaceSource(track, this.context.createMediaStreamSource(new MediaStream([track])));
	}

	setSourceNode(track: MediaStreamTrack, source: MediaStreamAudioSourceNode): void {
		this.replaceSource(track, source);
	}

	clearSource(): void {
		this.source?.disconnect();
		this.source = null;
		this.sourceTrack = null;
	}

	private replaceSource(track: MediaStreamTrack, source: MediaStreamAudioSourceNode): void {
		if (this.disposed) {
			source.disconnect();
			return;
		}
		source.connect(this.inputMix);
		this.source?.disconnect();
		this.source = source;
		this.sourceTrack = track;
	}

	// VADゲート除去済み: 発話表示はレベル計測側が担う。
	readGateOpen(): boolean | null {
		return null;
	}

	setMixerOwnsInputVolume(owns: boolean): void {
		if (this.mixerOwnsInputVolume === owns) return;
		this.mixerOwnsInputVolume = owns;
		// 単一所有への切替は即時確定する。ランプを残すとミキサー
		// プリアンプと過渡的に二重適用になる。
		const target = inputVoiceVolumePercentToGain(owns ? 100 : this.resolveConfig().inputVolumePercent);
		this.volume.gain.cancelScheduledValues(this.context.currentTime);
		this.volume.gain.setValueAtTime(target, this.context.currentTime);
	}

	configure(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		this.applyParameters(this.resolveConfig());
		return Promise.resolve();
	}

	private applyParameters(config: VoiceInputConfig): void {
		this.volume.gain.setTargetAtTime(
			inputVoiceVolumePercentToGain(this.mixerOwnsInputVolume ? 100 : config.inputVolumePercent),
			this.context.currentTime,
			VOLUME_TIME_CONSTANT,
		);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.clearSource();
		this.inputMix.disconnect();
		this.volume.disconnect();
	}
}

export interface VoiceInputProcessorEvents {
	onSourceRateChanged(processor: VoiceInputTrackProcessor): void;
	onGraphStalled(processor: VoiceInputTrackProcessor): void;
	onGraphFailed(processor: VoiceInputTrackProcessor): void;
}

export class VoiceInputTrackProcessor implements TrackProcessor<Track.Kind.Audio> {
	readonly name = 'fluxer-voice-input-processor';
	processedTrack?: MediaStreamTrack;
	private state: 'idle' | 'live' | 'destroyed' = 'idle';
	private lease: VoiceInputContextLease | null = null;
	private graph: VoiceInputGraph | null = null;
	private destination: MediaStreamAudioDestinationNode | null = null;
	// AF1: studio2ミキサーはこの単一入力AudioContext内で動き、Master OUTが
	// processedTrackとして既存の単一マイクpublish経路で送られる。
	private mixer: StudioMixerGraph | null = null;
	private unregisterMixer: (() => void) | null = null;
	private stallTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly onContextStateChange = () => this.watchContextState();

	constructor(
		private readonly channelCount: VoiceInputChannelCount,
		private readonly events: VoiceInputProcessorEvents,
	) {}

	async init(opts: ProcessorOptions<Track.Kind.Audio>): Promise<void> {
		if (this.state !== 'idle') throw new Error(`Voice input processor cannot start while ${this.state}`);
		const acquired = acquireVoiceInputSource(opts.track);
		if (!acquired) throw new Error('Voice input processor has no AudioContext');
		this.lease = acquired.lease;
		const context = acquired.lease.context;
		this.graph = new VoiceInputGraph(context, this.channelCount, resolveVoiceInputConfig);
		// 入力音量の所有をソース接続前に固定する（過渡の二重適用防止）。
		this.graph.setMixerOwnsInputVolume(true);
		this.graph.setSourceNode(opts.track, acquired.source);
		if (this.state !== 'idle') throw new Error(`Voice input processor cannot start while ${this.state}`);
		this.destination = context.createMediaStreamDestination();
		// Master OUTはステレオ(単一Master送信)。ミキサーは常に経由し、
		// 有効/無効も別経路も存在しない: graph -> fixed-mono -> Master
		// OUT -> destination の単一経路だけが送信される。
		this.destination.channelCount = 2;
		this.destination.channelCountMode = 'explicit';
		this.destination.channelInterpretation = 'speakers';
		this.mixer = new StudioMixerGraph(context, loadStudioTrackConfigs());
		this.graph.output.connect(this.mixer.inputNode('fixed-mono'));
		this.mixer.masterOut.connect(this.destination);
		this.unregisterMixer = registerLiveStudioMixer(this.mixer, 'publish');
		const processedTrack = this.destination.stream.getAudioTracks()[0];
		if (!processedTrack) throw new Error('Voice input processor produced no output track');
		this.processedTrack = processedTrack;
		this.state = 'live';
		context.addEventListener('statechange', this.onContextStateChange);
		this.watchContextState();
		void this.graph.configure();
	}

	async restart(opts: ProcessorOptions<Track.Kind.Audio>): Promise<void> {
		const graph = this.graph;
		if (this.state !== 'live' || !graph) return;
		try {
			graph.setSource(opts.track);
		} catch (error) {
			logger.warn('Voice input cannot read the restarted microphone in its AudioContext', {error});
			graph.clearSource();
			this.events.onSourceRateChanged(this);
		}
	}


	configure(): Promise<void> {
		if (this.state !== 'live' || !this.graph) return Promise.resolve();
		return this.graph.configure();
	}


	readGateOpen(): boolean | null {
		if (this.state !== 'live') return null;
		return this.graph?.readGateOpen() ?? null;
	}

	private watchContextState(): void {
		const context = this.lease?.context;
		if (this.state !== 'live' || !context) return;
		if (context.state === 'running') {
			this.clearStallTimer();
			return;
		}
		this.stallTimer ??= setTimeout(() => {
			this.stallTimer = null;
			if (this.state === 'live' && context.state !== 'running') this.events.onGraphStalled(this);
		}, CONTEXT_STALL_TIMEOUT_MS);
	}

	private clearStallTimer(): void {
		if (this.stallTimer === null) return;
		clearTimeout(this.stallTimer);
		this.stallTimer = null;
	}

	async destroy(): Promise<void> {
		if (this.state === 'destroyed') return;
		this.state = 'destroyed';
		this.clearStallTimer();
		this.lease?.context.removeEventListener('statechange', this.onContextStateChange);
		this.graph?.dispose();
		this.unregisterMixer?.();
		this.unregisterMixer = null;
		this.mixer?.dispose();
		this.mixer = null;
		this.destination?.disconnect();
		if (this.processedTrack && this.processedTrack.readyState !== 'ended') this.processedTrack.stop();
		this.lease?.release();
		this.graph = null;
		this.destination = null;
		this.lease = null;
	}
}

export function readVoiceInputProcessor(
	track: {getProcessor(): unknown} | null | undefined,
): VoiceInputTrackProcessor | null {
	const processor = track?.getProcessor();
	return processor instanceof VoiceInputTrackProcessor ? processor : null;
}
