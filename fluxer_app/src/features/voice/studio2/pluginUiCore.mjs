// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pure math / classification for the built-in plugin editors (EQ III /
// Dyn III reference) and the VST3 authorization-recovery UI. Kept free of
// React/DOM so node tests can prove the drawn curve is the curve the DSP
// actually applies, and that a host failure is never relabelled as an
// authorization verdict.

// ---- EQ III frequency response -------------------------------------------
// RBJ biquad magnitude, the same coefficients Web Audio's BiquadFilterNode
// uses for highpass / peaking / lowpass, so the graph line is the real
// summed response of the three engine bands (not a line joining points).
export function eqBandResponseDb(band, freqHz, sampleRate = 48000) {
	if (!band || band.on === false || !(freqHz > 0)) return 0;
	const f0 = Math.min(20000, Math.max(20, band.freq));
	const q = Math.min(18, Math.max(0.1, band.q ?? 1));
	const gainDb = band.type === 1 ? Math.min(24, Math.max(-24, band.gain ?? 0)) : 0;
	const w0 = (2 * Math.PI * f0) / sampleRate;
	const cosW0 = Math.cos(w0);
	const alpha = Math.sin(w0) / (2 * q);
	let b0, b1, b2, a0, a1, a2;
	if (band.type === 0) {
		// highpass
		b0 = (1 + cosW0) / 2; b1 = -(1 + cosW0); b2 = (1 + cosW0) / 2;
		a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha;
	} else if (band.type === 2) {
		// lowpass
		b0 = (1 - cosW0) / 2; b1 = 1 - cosW0; b2 = (1 - cosW0) / 2;
		a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha;
	} else {
		// peaking
		const bigA = 10 ** (gainDb / 40);
		b0 = 1 + alpha * bigA; b1 = -2 * cosW0; b2 = 1 - alpha * bigA;
		a0 = 1 + alpha / bigA; a1 = -2 * cosW0; a2 = 1 - alpha / bigA;
	}
	const w = (2 * Math.PI * Math.min(freqHz, sampleRate / 2 - 1)) / sampleRate;
	const cosW = Math.cos(w), cos2W = Math.cos(2 * w);
	const sinW = Math.sin(w), sin2W = Math.sin(2 * w);
	const numRe = b0 + b1 * cosW + b2 * cos2W;
	const numIm = -(b1 * sinW + b2 * sin2W);
	const denRe = a0 + a1 * cosW + a2 * cos2W;
	const denIm = -(a1 * sinW + a2 * sin2W);
	const mag2 = (numRe ** 2 + numIm ** 2) / Math.max(1e-24, denRe ** 2 + denIm ** 2);
	return 10 * Math.log10(Math.max(1e-12, mag2));
}

export function eqResponseDb(bands, freqHz, sampleRate = 48000) {
	return bands.reduce((sum, band) => sum + eqBandResponseDb(band, freqHz, sampleRate), 0);
}

// ---- Dyn III transfer curve ----------------------------------------------
// Soft-knee static curve. Compressor/limiter: unity below threshold,
// 1/ratio slope above, quadratic knee blend. Gate: unity above threshold,
// input+range below (range down to -100dB in the DSP), knee blend between.
// The live cursor is plotted from measured input/output, so overshoot
// (attack/release lag) visibly leaves this static curve.
export function dynTransferDb(params, inputDb) {
	const threshold = params.threshold;
	const knee = Math.min(40, Math.max(0, params.knee ?? 0));
	if (params.kind === 'iGATE') {
		// Range -100 is the UI -∞ sentinel: closed gain is exactly 0 and
		// the curve (and GR) go to -∞, matching the worklet gate DSP.
		const range = Math.min(0, params.range ?? -100);
		const closedGain = range <= -100 ? 0 : 10 ** (range / 20);
		const below = closedGain === 0 ? -Infinity : inputDb + range;
		if (knee <= 0) return inputDb >= threshold ? inputDb : below;
		if (inputDb >= threshold + knee / 2) return inputDb;
		if (inputDb <= threshold - knee / 2) return below;
		const t = (inputDb - (threshold - knee / 2)) / knee; // 0..1 across knee
		const blend = t * t * (3 - 2 * t);
		const gain = closedGain + (1 - closedGain) * blend;
		return gain <= 0 ? -Infinity : inputDb + 20 * Math.log10(gain);
	}
	if (params.kind === 'iLIMIT') {
		// True limiter static curve: unity below the ceiling, flat at the
		// ceiling above (infinite ratio), soft-knee blend between.
		const over = inputDb - threshold;
		if (knee <= 0) return Math.min(inputDb, threshold);
		if (over <= -knee / 2) return inputDb;
		if (over >= knee / 2) return threshold;
		return inputDb - ((over + knee / 2) ** 2) / (2 * knee);
	}
	const ratio = Math.min(20, Math.max(1, params.ratio ?? 3));
	const slope = 1 / ratio;
	if (knee <= 0) {
		return inputDb <= threshold ? inputDb : threshold + (inputDb - threshold) * slope;
	}
	const over = inputDb - threshold;
	if (2 * over < -knee) return inputDb;
	if (2 * over > knee) return threshold + over * slope;
	// Standard soft-knee quadratic (same shape as DynamicsCompressorNode).
	return inputDb + ((slope - 1) * (over + knee / 2) ** 2) / (2 * knee);
}

// ---- VST3 rescan matching -------------------------------------------------
// A WaveShell bundle holds many inner plugins. Rescan recovery must find
// THE SAME plugin again: exact path+classId first, then exact name inside
// the same bundle, then exact name anywhere. It must never fall back to
// the first class in the shell (that silently rewired the slot to a
// different, possibly unlicensed, plugin and then reported it as
// unauthorized) and never to an entry without a classId.
export function matchVstRescanEntry(catalog, slot) {
	const usable = (catalog ?? []).filter((entry) => entry && entry.classId);
	if (!slot) return null;
	if (slot.vstPath && slot.vstClassId) {
		const exact = usable.find(
			(entry) => entry.path === slot.vstPath && entry.classId.toLowerCase() === String(slot.vstClassId).toLowerCase(),
		);
		if (exact) return exact;
	}
	const name = String(slot.plugin ?? '').replace(/^VST3:?/, '').trim();
	if (!name) return null;
	return (
		usable.find((entry) => entry.path === slot.vstPath && entry.name === name) ??
		usable.find((entry) => entry.name === name) ??
		null
	);
}

// ---- VST3 failure classification ------------------------------------------
// Authorization is only ever a *possibility* the vendor popup / licence
// manager can confirm. Load, class-resolution, initialize and processing
// failures are host errors with a stage; labelling every failure
// "unauthorized" is what made licensed plugins look unlicensed.
export function vstFailureGuidance(error, hasClassId) {
	if (!hasClassId) {
		return {
			kind: 'missing-class-id',
			text: 'クラスIDが保存されていないため起動できません（認可の問題ではありません）。インサートメニューからプラグインを選び直してください。',
		};
	}
	const message = String(error ?? '');
	// add43 (io build36, Waves以外): -2147467262 = 0x80004002 =
	// kNoInterface. The plugin answered that it does not implement the
	// interface the host asked for (未実装インターフェース応答). That is
	// a host/plugin interface mismatch, not an authorization verdict, so
	// it is classified before the possible-authorization patterns even
	// if the message also mentions a licence.
	if (/-2147467262|kNoInterface|0x80004002/i.test(message)) {
		return {
			kind: 'host-error',
			text: 'プラグインが、ホストが求めた入口（インターフェース）を実装していないという応答です（kNoInterface / -2147467262）。認可が通っていないとは判定していません。ホスト側の接続の問題として再試行してください。解消しない場合は stage と結果コードが切り分け情報になります。',
		};
	}
	// add43 crash isolation: the separate VST3 host process crashed,
	// timed out or was restarted. Audio bypasses; the renderer spends
	// at most one automatic reconnect. Never an authorization verdict.
	if (/stage=hostCrash|stage=hostTimeout|stage=hostRestarted/.test(message)) {
		return {
			kind: 'host-error',
			text: 'プラグイン用ホストが停止／応答なしになりました（音声は素通りします）。自動再接続は最大1回です。認可とは判定していません。解消しない場合は再試行してください。',
		};
	}
	if (/未認可|ライセンス|authoriz|licen[cs]e|stage=enumerate|stage=classNotFound|0クラス/i.test(message)) {
		return {
			kind: 'possible-authorization',
			text: '認可が原因の可能性があります（断定はできません）。Waves Central / iLok License Manager でライセンスが有効か確認し、認可ポップアップが出た場合はそちらで完了してから再スキャン・再試行してください。',
		};
	}
	return {
		kind: 'host-error',
		text: 'ホスト側の接続エラーです（未認可とは判定していません）。上の stage 表示を確認し、再試行してください。解消しない場合はその stage と結果コードが切り分け情報になります。',
	};
}
