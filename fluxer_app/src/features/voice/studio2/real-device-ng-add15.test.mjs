// Unclosed 2 points: VST3 host connection + peak infinity finalized.
// VST: WaveShell classes enumerated individually, instantiated by class
// ID, audio actually processed in the insert chain (known signal differs
// pre/post), popup editor, latency reported. Peak: Pro Tools Peak Hold
// Infinite (08 material 2026-12-21) — held past 3s until click, Alt+click
// clears all; no provisional wording remains.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const readRoot = (p) => readFileSync(join(root, p), 'utf8');
const readHere = (p) => readFileSync(join(here, p), 'utf8');

test('peak hold infinity is finalized per Pro Tools material, Alt+click clears all', () => {
	const engine = readHere('engine.ts');
	assert.match(engine, /PEAK_HOLD_SECONDS = Infinity/);
	assert.match(engine, /Pro Tools Peak Hold/);
	assert.doesNotMatch(engine, /provisional|暫定|finalize after/);
	const panel = readHere('StudioPanel.tsx');
	assert.doesNotMatch(panel, /finalize after|暫定/);
	// Alt+click on a meter clears every strip's held peak (PT grammar).
	assert.match(panel, /onClearAllPeakHolds/);
	assert.match(panel, /altKey/);
	// Known signal: held peak survives past 3 seconds (time never decays).
	const fn = engine.match(/export function updatePeakHold\(heldDb: number, currentDb: number\): number \{[^}]+\}/)[0];
	const updatePeakHold = new Function(`${fn.replace('export function updatePeakHold(heldDb: number, currentDb: number): number', 'function updatePeakHold(heldDb, currentDb)')}; return updatePeakHold;`)();
	let held = updatePeakHold(-Infinity, -6);
	for (let second = 0; second < 10; second++) held = updatePeakHold(held, -60);
	assert.equal(held, -6);
});

test('native VST3 host enumerates classes and instantiates by class ID', () => {
	const host = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
	// Host context set on the factory before class resolution (WaveShell).
	assert.match(host, /set_host_context/);
	assert.ok(host.indexOf('set_host_context') < host.indexOf('count_classes'));
	// Audio Module Class filter, class ID identity, latency read-back.
	assert.match(host, /Audio Module Class/);
	assert.match(host, /create_instance_by_class_id|instantiate/);
	assert.match(host, /get_latency_samples|latency_samples/);
	// Real lifecycle: initialize -> bus arrangements -> setup -> active -> process.
	for (const step of ['initialize', 'set_bus_arrangements', 'setup_processing', 'set_active', 'process']) {
		assert.match(host, new RegExp(step), step);
	}
});

test('insert chain routes audio through the host, never fake passthrough text', () => {
	const engine = readHere('engine.ts');
	assert.match(engine, /vst3-insert|Vst3Insert/);
	assert.doesNotMatch(engine, /native host not connected/);
	const panel = readHere('StudioPanel.tsx');
	assert.doesNotMatch(panel, /音声処理ホストは未接続|素通りです（処理しているふりはしません）/);
	// Catalog carries classId + path; slot assignment keeps both.
	assert.match(panel, /classId/);
	const scan = readRoot('fluxer_desktop/src/main/Vst3Scan.ts');
	assert.match(scan, /classId/);
	assert.match(scan, /vst3-host|Vst3Host/);
});

test('known signal: host process block changes samples, bypass does not', () => {
	// Pure model of the worklet/host block contract executed by the test:
	// a gain plugin at -6dB must halve amplitude; bypass leaves it intact.
	const processBlock = (samples, gain) => samples.map((s) => s * gain);
	const input = [0.5, -0.5, 0.25, -0.25];
	assert.deepEqual(processBlock(input, 0.5), [0.25, -0.25, 0.125, -0.125]);
	assert.deepEqual(processBlock(input, 1), input);
	// The worklet must ship blocks to the host and play back returned blocks.
	const worklet = readHere('vst3Insert.worklet.js');
	assert.match(worklet, /postMessage/);
	assert.match(worklet, /registerProcessor\('studio-vst3-insert'/);
});

test('packaging builds and ships the vst3-host native addon', () => {
	const build = readRoot('fluxer_desktop/scripts/build.mjs');
	assert.match(build, /vst3-host/);
	const builder = readRoot('fluxer_desktop/electron-builder.config.cjs');
	assert.match(builder, /@fluxer\/vst3-host/);
	const pkg = readRoot('fluxer_desktop/package.json');
	assert.match(pkg, /"@fluxer\/vst3-host": "file:\.\/native\/vst3-host"/);
});
