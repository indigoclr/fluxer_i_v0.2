// SPDX-License-Identifier: AGPL-3.0-or-later
//
// True dynamics DSP for iGATE / iLIMIT (DynamicsCompressorNode cannot
// express either: a gate is not a 20:1 compressor plus a parallel floor,
// and a limiter must hold its ceiling during the attack). The math here
// is identical to the numeric models in core.mjs
// (createGateProcessor / createLimiterProcessor), which the node tests
// execute sample by sample. Params arrive by port message; gain
// reduction is posted back at a throttled rate for the GR meter.

const envCoeff = (ms) => Math.exp(-1 / Math.max(1, (ms / 1000) * sampleRate));
const dbToGain = (db) => (db === -Infinity ? 0 : 10 ** (db / 20));
const gainToDb = (g) => (g <= 0 ? -Infinity : 20 * Math.log10(g));
const GR_POST_FRAMES = 2048;

class StudioGateProcessor extends AudioWorkletProcessor {
	constructor(options) {
		super();
		this.channels = options?.processorOptions?.channels === 1 ? 1 : 2;
		this.params = {thresholdDb: -40, rangeDb: -Infinity, kneeDb: 0, attackMs: 10, releaseMs: 200};
		this.env = 0;
		this.gain = 0;
		this.framesSincePost = 0;
		this.disposed = false;
		this.port.onmessage = ({data}) => {
			if (data.type === 'dispose') this.disposed = true;
			if (data.type === 'params') this.params = {...this.params, ...data.params};
		};
	}

	staticGainDb(levelDb) {
		const {thresholdDb, rangeDb, kneeDb} = this.params;
		const range = rangeDb <= -100 ? -Infinity : Math.min(0, rangeDb);
		const knee = Math.min(40, Math.max(0, kneeDb));
		if (knee <= 0) return levelDb >= thresholdDb ? 0 : range;
		if (levelDb >= thresholdDb + knee / 2) return 0;
		if (levelDb <= thresholdDb - knee / 2) return range;
		const t = (levelDb - (thresholdDb - knee / 2)) / knee;
		const blend = t * t * (3 - 2 * t);
		const closedGain = range === -Infinity ? 0 : dbToGain(range);
		return gainToDb(closedGain + (1 - closedGain) * blend);
	}

	process(inputs, outputs) {
		if (this.disposed) return false;
		const input = inputs[0];
		const output = outputs[0];
		if (!input || input.length === 0) return true;
		const attackCoeff = envCoeff(Math.max(0.01, this.params.attackMs));
		const releaseCoeff = envCoeff(Math.max(0.01, this.params.releaseMs));
		const frames = input[0].length;
		for (let i = 0; i < frames; i++) {
			let peak = 0;
			for (let c = 0; c < input.length; c++) peak = Math.max(peak, Math.abs(input[c][i]));
			this.env = peak + (this.env - peak) * (peak > this.env ? attackCoeff : releaseCoeff);
			const target = dbToGain(this.staticGainDb(gainToDb(this.env)));
			const coeff = target > this.gain ? attackCoeff : releaseCoeff;
			this.gain = target + (this.gain - target) * coeff;
			if (this.gain < 1e-7) this.gain = 0; // range -∞ closed = exact silence
			for (let c = 0; c < output.length; c++) {
				output[c][i] = (input[Math.min(c, input.length - 1)][i] ?? 0) * this.gain;
			}
		}
		this.framesSincePost += frames;
		if (this.framesSincePost >= GR_POST_FRAMES) {
			this.framesSincePost = 0;
			this.port.postMessage({type: 'gr', grDb: gainToDb(this.gain)});
		}
		return true;
	}
}

class StudioLimiterProcessor extends AudioWorkletProcessor {
	constructor(options) {
		super();
		this.channels = options?.processorOptions?.channels === 1 ? 1 : 2;
		this.params = {gainDb: 0, ceilingDb: -1, kneeDb: 0, attackMs: 1, releaseMs: 100};
		this.grDb = 0;
		this.framesSincePost = 0;
		this.disposed = false;
		this.port.onmessage = ({data}) => {
			if (data.type === 'dispose') this.disposed = true;
			if (data.type === 'params') this.params = {...this.params, ...data.params};
		};
	}

	process(inputs, outputs) {
		if (this.disposed) return false;
		const input = inputs[0];
		const output = outputs[0];
		if (!input || input.length === 0) return true;
		const p = this.params;
		// DSP clamps, independent of UI ranges: gain -∞..+48 (the -60 UI
		// sentinel is -∞), attack >= 0.01ms, release >= 1ms.
		const drive = dbToGain(p.gainDb <= -60 ? -Infinity : Math.min(48, p.gainDb));
		const ceilingDb = Math.min(0, p.ceilingDb);
		const ceiling = dbToGain(ceilingDb);
		const knee = Math.min(40, Math.max(0, p.kneeDb));
		const attackCoeff = envCoeff(Math.max(0.01, p.attackMs));
		const releaseCoeff = envCoeff(Math.max(1, p.releaseMs));
		const frames = input[0].length;
		for (let i = 0; i < frames; i++) {
			let peak = 0;
			for (let c = 0; c < input.length; c++) peak = Math.max(peak, Math.abs(input[c][i] * drive));
			const over = gainToDb(peak) - ceilingDb;
			let targetGrDb;
			if (over <= -knee / 2) targetGrDb = 0;
			else if (knee <= 0 || over >= knee / 2) targetGrDb = -over;
			else targetGrDb = -((over + knee / 2) ** 2) / (2 * knee);
			const coeff = targetGrDb < this.grDb ? attackCoeff : releaseCoeff;
			this.grDb = targetGrDb + (this.grDb - targetGrDb) * coeff;
			const g = drive * dbToGain(this.grDb);
			for (let c = 0; c < output.length; c++) {
				const v = (input[Math.min(c, input.length - 1)][i] ?? 0) * g;
				output[c][i] = Math.min(ceiling, Math.max(-ceiling, v)); // ceiling held during attack
			}
		}
		this.framesSincePost += frames;
		if (this.framesSincePost >= GR_POST_FRAMES) {
			this.framesSincePost = 0;
			this.port.postMessage({type: 'gr', grDb: this.grDb});
		}
		return true;
	}
}

registerProcessor('studio-gate', StudioGateProcessor);
registerProcessor('studio-limiter', StudioLimiterProcessor);
