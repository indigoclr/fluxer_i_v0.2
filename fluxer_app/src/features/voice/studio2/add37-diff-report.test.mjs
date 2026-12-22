// SPDX-License-Identifier: AGPL-3.0-or-later
// Diff-report follow-up (audio-31-32-diff-report-2026-12-22.md):
// saved/absent/corrupt/shipped-storage conditions measured on the
// same known signal (evidence/diff-report.json). Determined:
// absent/empty/corrupt-JSON profiles load unity defaults, corr 1.0,
// green+audible; corrupt profile quarantines and writing recovers.
// Real defect found: semantically corrupt saved values were applied
// unvalidated -- muted:"false" silenced, faderDb:"-40" minimized
// green-but-inaudible, pan:"left" threw on AudioParam. Fix:
// sanitizeSavedTrack validates type/range on load, corrupt values
// fall back to unity defaults. True cause of io build32 silence
// remains undetermined; candidates are not asserted as cause.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const engine = readFileSync(join(here, 'engine.ts'), 'utf8');

test('saved track values are type/range validated on load', () => {
	assert.match(engine, /function sanitizeSavedTrack/);
	assert.match(engine, /typeof v === 'number' && Number\.isFinite\(v\)/);
	assert.match(engine, /typeof v === 'boolean'/);
	assert.match(engine, /num\(saved\.faderDb, -60, 12\)/);
	assert.match(engine, /num\(saved\.pan, -50, 50\)/);
	assert.match(engine, /const savedClean = sanitizeSavedTrack\(saved, fallback\)/);
	assert.doesNotMatch(engine, /Object\.entries\(saved\)\.filter/);
});

test('insert slots validate plugin/bypassed types', () => {
	assert.match(engine, /typeof s\.plugin !== 'string'/);
	assert.match(engine, /typeof s\.bypassed === 'boolean'/);
});

test('panel loader cannot bypass sanitization; graph tracks latest configs', () => {
	const panel = readFileSync(join(here, 'StudioPanel.tsx'), 'utf8');
	assert.match(panel, /sanitizeSavedTrack\(saved as never, fallback as never\)/);
	assert.doesNotMatch(panel, /Object\.entries\(saved\)\.filter/);
	// Safety latch/reset reapplies lastConfigs; applyConfigs must refresh it.
	const apply = engine.slice(engine.indexOf('\tapplyConfigs(configs: Array<EngineTrackConfig>): void {\n\t\t// Always track'));
	assert.match(apply.slice(0, 400), /this\.lastConfigs = configs/);
	assert.match(engine, /this\.lastConfigs\.length > 0 \? this\.lastConfigs : loadStudioTrackConfigs\(\)/);
});
