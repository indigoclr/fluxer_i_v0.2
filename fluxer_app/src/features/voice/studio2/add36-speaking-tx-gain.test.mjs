// SPDX-License-Identifier: AGPL-3.0-or-later
// io build32: opponent side showed the green speaking indicator but
// heard no voice; NO plugins were inserted at all (gate unrelated,
// plugin-route explanation prohibited). Separation of the two paths:
// - speaking判定: analyser downmix RMS >= 0.0003 (-70dBFS) lights green
//   (VoiceSpeakingThreshold SPEAKING_AUDIBLE_RMS = LOCAL_MIN_RMS).
// - transmitted PCM: normal speech RMS ~0.058 (-24.7dBFS) attenuated
//   by -20dB already lands at RMS 0.0058, below the audible band
//   (REMOTE_PLAYBACK_MIN_RMS 0.006), yet still lights green in every
//   50ms window. Simultaneous measurement evidence:
//   virtual-device-check/audio-proof/evidence/speaking-pcm.json
//   (default no-insert: corr 1.0, gain 0dB, green+audible;
//    inputVolume10/fader-20: green 20/20, txCorr ~1, gain -20dB,
//    greenButInaudible).
// Fix: the effective mic transmit gain of the visible no-insert chain
// is computed (effectiveMicTxGainDb), recorded in the debug log on
// change, shown in the debug section, and warned below -20dB so a
// minimized chain names its stage instead of staying silent.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const readHere = (p) => readFileSync(join(here, p), 'utf8');
const readVoice = (p) => readFileSync(join(here, '..', p), 'utf8');

test('green threshold is far below the audible band (band exists)', () => {
	const threshold = readVoice('engine/VoiceSpeakingThreshold.ts');
	assert.match(threshold, /LOCAL_MIN_RMS = 0\.0003/);
	assert.match(threshold, /SPEAKING_AUDIBLE_RMS = LOCAL_MIN_RMS/);
	const participant = readVoice('engine/VoiceParticipantStateMachine.ts');
	assert.match(participant, /REMOTE_PLAYBACK_MIN_RMS = 0\.006/);
	// Speech RMS 0.058 attenuated -20dB: still 19x above green
	// threshold, below audible band.
	const attenuated = 0.058 * 10 ** (-20 / 20);
	assert.ok(attenuated >= 0.0003, 'lights green');
	assert.ok(attenuated < 0.006, 'below audible band');
});

test('effective mic tx gain is computed, recorded, warned, displayed', () => {
	const engine = readHere('engine.ts');
	assert.match(engine, /export function effectiveMicTxGainDb/);
	assert.match(engine, /export const TX_GAIN_WARN_DB = -20/);
	assert.match(engine, /recordDebugAction\(\s*`送信ゲイン実効/);
	assert.match(engine, /送信音量が最小化されています/);
	assert.match(engine, /txGainDb\(\)/);
	const debug = readHere('DebugLogSection.tsx');
	assert.match(debug, /送信ゲイン実効（無挿入チェーン）/);
	assert.match(debug, /studioEngine\.txGainDb\(\)/);
});

test('no plugin-route cause is asserted for this NG', () => {
	const engine = readHere('engine.ts');
	const fn = engine.slice(engine.indexOf('// Effective mic transmit gain'), engine.indexOf('TX_GAIN_WARN_DB'));
	assert.match(fn, /NO\s*\n\/\/ inserts/);
	assert.doesNotMatch(fn, /iGATE|iLIMIT|iCOMP|iEQ/);
});
