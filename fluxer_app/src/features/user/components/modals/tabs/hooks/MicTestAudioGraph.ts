// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	type VoiceInputChannelCount,
	type VoiceInputConfig,
	VoiceInputGraph,
} from '@app/features/voice/utils/VoiceInputProcessor';

export interface MicTestAudioGraph {
	analyser: AnalyserNode;
	outputGain: GainNode;
	outputNode: AudioNode;
	playbackTarget: AudioNode;
	configure: () => Promise<void>;
	dispose: () => void;
}

interface CreateMicTestAudioGraphOptions {
	signal: AbortSignal;
	source: MediaStreamAudioSourceNode;
	sourceTrack: MediaStreamTrack;
	channelCount: VoiceInputChannelCount;
	resolveConfig: () => VoiceInputConfig;
	outputGain: number;
	playbackTarget: AudioNode;
	playbackDelaySeconds: number;
}

export function createMicTestAudioGraph({
	signal,
	source,
	sourceTrack,
	channelCount,
	resolveConfig,
	outputGain,
	playbackTarget,
	playbackDelaySeconds,
}: CreateMicTestAudioGraphOptions): MicTestAudioGraph {
	signal.throwIfAborted();
	const audioContext = source.context as AudioContext;
	const inputGraph = new VoiceInputGraph(audioContext, channelCount, resolveConfig);
	inputGraph.setSourceNode(sourceTrack, source);
	const analyser = audioContext.createAnalyser();
	const delay = audioContext.createDelay(Math.max(1, playbackDelaySeconds + 0.25));
	const outputGainNode = audioContext.createGain();
	analyser.fftSize = 2048;
	analyser.smoothingTimeConstant = 0.2;
	delay.delayTime.value = playbackDelaySeconds;
	outputGainNode.gain.value = outputGain;
	// No soft clip in the mic-test graph: the playback target is the
	// shared voice context destination (already master-soft-clipped),
	// so a second waveshaper here would double-process the test signal.
	inputGraph.output.connect(analyser);
	analyser.connect(delay);
	delay.connect(outputGainNode);
	outputGainNode.connect(playbackTarget);
	void inputGraph.configure();

	let disposed = false;
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		signal.removeEventListener('abort', dispose);
		inputGraph.dispose();
		analyser.disconnect();
		delay.disconnect();
		outputGainNode.disconnect();
	};
	signal.addEventListener('abort', dispose, {once: true});

	return {
		analyser,
		outputGain: outputGainNode,
		outputNode: outputGainNode,
		playbackTarget,
		configure: () => inputGraph.configure(),
		dispose,
	};
}
