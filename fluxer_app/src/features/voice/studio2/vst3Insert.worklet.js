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
		this.pendingBySeq = new Map();
		this.nextPlaySeq = 0;
		this.underrunBlocks = 0;
		this.overrunBlocks = 0;
		this.droppedBlocks = 0;
		this.current = null;
		this.currentFrame = 0;
		this.port.onmessage = ({data}) => {
			if (data.type === 'dispose') this.disposed = true;
			if (data.type === 'bypass') this.bypass = data.value === true;
			if (data.type === 'processed') {
				// Ordered playback by seq: parallel IPC completions must not
				// reorder audio. Stale blocks are dropped and counted.
				const seq = typeof data.seq === 'number' ? data.seq : this.nextPlaySeq;
				if (seq < this.nextPlaySeq) {
					this.droppedBlocks++;
				} else {
					this.pendingBySeq.set(seq, new Float32Array(data.buffer));
					while (this.pendingBySeq.has(this.nextPlaySeq)) {
						this.queue.push(this.pendingBySeq.get(this.nextPlaySeq));
						this.pendingBySeq.delete(this.nextPlaySeq);
						this.nextPlaySeq++;
					}
					// If a block never returns, do not stall forever: after a
					// bounded gap, skip it (counted) and continue in order.
					if (this.pendingBySeq.size > 8) {
						this.droppedBlocks++;
						this.nextPlaySeq++;
						while (this.pendingBySeq.has(this.nextPlaySeq)) {
							this.queue.push(this.pendingBySeq.get(this.nextPlaySeq));
							this.pendingBySeq.delete(this.nextPlaySeq);
							this.nextPlaySeq++;
						}
					}
				}
				while (this.queue.length > 8) {
					this.queue.shift();
					this.overrunBlocks++;
					this.droppedBlocks++;
				}
				if ((this.underrunBlocks + this.overrunBlocks + this.droppedBlocks) % 64 === 1) {
					this.port.postMessage({
						type: 'bridge-stats',
						underrun: this.underrunBlocks,
						overrun: this.overrunBlocks,
						dropped: this.droppedBlocks,
					});
				}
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
				if (!this.current && frame === 0) this.underrunBlocks++;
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
