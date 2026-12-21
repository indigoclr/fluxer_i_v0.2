// SPDX-License-Identifier: AGPL-3.0-or-later
//
// VST3 insert bridge: collect 1024-frame blocks, ship them to the main
// thread (which runs the native VST3 host), and play back processed
// blocks from a small queue. Until the first processed block returns the
// output is silence (one block of latency, shown in the UI together with
// the plugin-reported latency). Bypass copies input straight through.

const BLOCK_FRAMES = 1024;

class StudioVst3InsertProcessor extends AudioWorkletProcessor {
	constructor(options) {
		super();
		this.channels = options?.processorOptions?.channels === 1 ? 1 : 2;
		this.bypass = false;
		this.disposed = false;
		this.seq = 0;
		this.collect = new Float32Array(BLOCK_FRAMES * this.channels);
		this.collectFrames = 0;
		this.queue = [];
		this.current = null;
		this.currentFrame = 0;
		this.port.onmessage = ({data}) => {
			if (data.type === 'dispose') this.disposed = true;
			if (data.type === 'bypass') this.bypass = data.value === true;
			if (data.type === 'processed') {
				this.queue.push(new Float32Array(data.buffer));
				// Bound the queue: drop oldest if the host stalls then bursts.
				while (this.queue.length > 8) this.queue.shift();
			}
		};
	}

	process(inputs, outputs) {
		const input = inputs[0];
		const output = outputs[0];
		if (!output || output.length === 0) return !this.disposed;
		const frames = output[0].length;
		if (this.bypass) {
			for (let ch = 0; ch < output.length; ch++) {
				const source = input?.[Math.min(ch, (input?.length ?? 1) - 1)];
				if (source) output[ch].set(source);
				else output[ch].fill(0);
			}
			return !this.disposed;
		}
		// Collect input into host blocks.
		for (let frame = 0; frame < frames; frame++) {
			for (let ch = 0; ch < this.channels; ch++) {
				const source = input?.[Math.min(ch, (input?.length ?? 1) - 1)];
				this.collect[this.collectFrames * this.channels + ch] = source ? source[frame] : 0;
			}
			this.collectFrames++;
			if (this.collectFrames === BLOCK_FRAMES) {
				const block = this.collect;
				this.collect = new Float32Array(BLOCK_FRAMES * this.channels);
				this.collectFrames = 0;
				this.port.postMessage({type: 'block', seq: this.seq++, channels: this.channels, buffer: block.buffer}, [
					block.buffer,
				]);
			}
		}
		// Play back processed blocks.
		for (let frame = 0; frame < frames; frame++) {
			if (!this.current) {
				this.current = this.queue.shift() ?? null;
				this.currentFrame = 0;
			}
			for (let ch = 0; ch < output.length; ch++) {
				const sourceChannel = Math.min(ch, this.channels - 1);
				output[ch][frame] = this.current
					? this.current[this.currentFrame * this.channels + sourceChannel]
					: 0;
			}
			if (this.current) {
				this.currentFrame++;
				if (this.currentFrame >= BLOCK_FRAMES) this.current = null;
			}
		}
		return !this.disposed;
	}
}

registerProcessor('studio-vst3-insert', StudioVst3InsertProcessor);
