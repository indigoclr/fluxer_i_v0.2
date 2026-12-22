// SPDX-License-Identifier: AGPL-3.0-or-later
// build31 (74290d6f) -> build32 (57dd841f) audio diff investigation.
// io: mic reached the peer on build31, not on build32; iGATE was NOT
// inserted, so the earlier "default iGATE gated the mic" cause is
// retracted. Enumerating the 31->32 diff shows no unconditional
// gain/mute/routing/transmit change; the conditional silence paths
// found are pinned and fixed here:
// 1. dynamics worklet splice failure after disconnect left no wire
//    (strip silent) instead of restoring the unity passthrough.
// 2. device dedupe collapsed empty-deviceId devices into one per kind.
// 3. app-audio picker persisted inputSource before a pick connected;
//    cancelling left the extra track saved as app-audio (silent after
//    restart). Only a successful connect may become the saved source.
// Empty-profile defaults stay unity (fader 0dB, unmuted, no inserts),
// which the audio-proof environment correlates at 1.0.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {dedupeAudioDevices} from './sheetCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const readHere = (p) => readFileSync(join(here, p), 'utf8');

test('dedupe keeps distinct empty-deviceId devices, drops aliases', () => {
	const devices = [
		{kind: 'audioinput', deviceId: 'default', label: 'Default'},
		{kind: 'audioinput', deviceId: '', label: 'Mic A'},
		{kind: 'audioinput', deviceId: '', label: 'Mic B'},
		{kind: 'audioinput', deviceId: 'real-1', label: 'Mic A'},
		{kind: 'audioinput', deviceId: 'real-1', label: 'Mic A dup'},
	];
	const out = dedupeAudioDevices(devices);
	assert.deepEqual(out.map((d) => d.label), ['Mic A', 'Mic B', 'Mic A']);
});

test('dynamics splice failure restores unity passthrough', () => {
	const engine = readHere('engine.ts');
	const catchBlock = engine.slice(engine.indexOf('Processor construction/splice failed'));
	assert.match(catchBlock, /input\.connect\(output\)/);
	assert.match(catchBlock, /worklet\?\.disconnect\(\)/);
});

test('app-audio source persists only after successful connect', () => {
	const panel = readHere('StudioPanel.tsx');
	assert.doesNotMatch(panel, /onClick=\{\(\) => \{ set\(\{inputSource: 'アプリ音声（ステレオ）'\}\)/);
	assert.match(panel, /onConnected\?\.\(\)/);
	assert.match(panel, /onConnected=\{\(\) => setTracks/);
});

test('retracted iGATE cause is not asserted as fact', () => {
	const engine = readHere('engine.ts');
	assert.match(engine, /earlier\s*\n\/\/ claim that this silenced the mic via a default iGATE was retracted/);
});

test('worklet processor crash restores passthrough, never permanent silence', () => {
	const engine = readHere('engine.ts');
	assert.equal((engine.match(/onprocessorerror/g) ?? []).length, 2);
	assert.match(engine, /dynamics processor crashed/);
	assert.match(engine, /runtime\.node = this\.ctx\.createGain\(\)/);
});
