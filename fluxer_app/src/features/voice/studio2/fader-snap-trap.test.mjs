// Fader 0 dB snap trap (CHECKLIST撮影 2026-12-22実測):
// Shift+drag 60px from 0 dB left the fader at 0.0 dB. Cause: the
// incremental drag accumulator was snapped on every pointermove, so
// each fine step (<=0.25 dB) reset to 0 and never accumulated.
// Fix: faderDragDb returns the raw accumulator; StudioPanel snaps
// only the emitted value.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {faderDragDb, snapFaderDb} from './sheetCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));

test('incremental fine drag from 0 dB accumulates past the snap window', () => {
	let current = 0;
	for (let i = 0; i < 16; i++) {
		current = faderDragDb({startDb: current, deltaPx: -3.75, heightPx: 146, fine: true});
	}
	assert.ok(current > 0.25, `fine drag must escape snap window, got ${current}`);
	assert.ok(snapFaderDb(current) > 0, 'emitted value moves off 0 dB');
});

test('small fine step is raw (unsnapped) but emission still snaps', () => {
	const raw = faderDragDb({startDb: 0, deltaPx: -3.75, heightPx: 146, fine: true});
	assert.ok(raw > 0 && raw <= 0.25, `raw step inside snap window, got ${raw}`);
	assert.equal(snapFaderDb(raw), 0);
});

test('panel emits snapped value while keeping raw accumulator', () => {
	const panel = readFileSync(join(here, 'StudioPanel.tsx'), 'utf8');
	assert.match(panel, /onChange\(snapFaderDb\(Math\.round\(current \* 100\) \/ 100\)\)/);
	assert.doesNotMatch(panel, /current = snapFaderDb/);
});
