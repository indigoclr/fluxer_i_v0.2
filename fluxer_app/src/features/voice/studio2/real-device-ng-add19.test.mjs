// SPDX-License-Identifier: AGPL-3.0-or-later
// io real-device NG: (1) authorized VST judged unauthorized, (2) built-in
// plugin UI unlike EQ III / Dyn III.
// Root causes pinned here: Factory2/3 slots were read past the end of the
// IPluginFactory vtable and their QI references leaked across
// ExitDll/FreeLibrary (shell then enumerates zero/wrong classes); every
// host error was labelled unauthorized; rescan rewired the slot to the
// first class in the WaveShell bundle; classId-less scan rows were
// assignable dead ends. Built-in UI was a generic slider list with a
// straight line joining three EQ points and a knee-less Dyn curve.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {dynTransferDb, eqResponseDb, matchVstRescanEntry, vstFailureGuidance} from './pluginUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const readRoot = (p) => readFileSync(join(root, p), 'utf8');
const readHere = (p) => readFileSync(join(here, p), 'utf8');

test('native host calls Factory2/3 through their own interface vtables and releases QI refs', () => {
	const vst3 = readRoot('fluxer_desktop/native/vst3-host/src/vst3.rs');
	assert.match(vst3, /struct PluginFactory2Vtable/);
	assert.match(vst3, /struct PluginFactory3Vtable/);
	// The v1 vtable struct must not declare Factory2/3 slots.
	const v1 = vst3.slice(vst3.indexOf('struct PluginFactoryVtable'), vst3.indexOf('struct PluginFactory2Vtable'));
	assert.doesNotMatch(v1, /get_class_info2|set_host_context/);
	const lib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
	assert.match(lib, /\*const \*const PluginFactory3Vtable/);
	assert.match(lib, /\*const \*const PluginFactory2Vtable/);
	assert.match(lib, /drop\(factory3\)/);
	assert.match(lib, /drop\(factory2\)/);
	// add44: setHostContext refusal is non-fatal (the TUID fix makes
	// this call live on Windows for the first time); the guarantee
	// moved from a stage error to enumeration/instantiate staging.
	assert.match(lib, /set_host_context/);
	assert.doesNotMatch(lib, /stage=hostContext/);
	// Fixture vends distinct interface pointers/vtables like a real shell.
	const fixture = readRoot('fluxer_desktop/native/vst3-host/test-fixture/fake-vst3.c');
	assert.match(fixture, /fact2_vtable/);
	assert.match(fixture, /fact3_vtable/);
	assert.match(fixture, /fact_from2|fact_from3/);
});

test('host failures carry a stage and are never an authorization verdict', () => {
	const lib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
	for (const stage of ['stage=classNotFound', 'stage=createInstance', 'stage=initialize', 'stage=setupProcessing']) {
		assert.ok(lib.includes(stage), stage);
	}
	assert.doesNotMatch(lib, /未認可のシェルは0クラス/);
	const scan = readRoot('fluxer_desktop/src/main/Vst3Scan.ts');
	assert.match(scan, /stage=enumerate 0クラス/);
	assert.doesNotMatch(scan, /未認可（ライセンス未有効）の可能性があります/);
	const panel = readHere('StudioPanel.tsx');
	assert.doesNotMatch(panel, /未認可の可能性があります。Waves Central/);
	assert.match(panel, /vstFailureGuidance/);
	// Classification: only enumerate/classNotFound may mention licence,
	// and only as a possibility; load/initialize are host errors.
	assert.equal(vstFailureGuidance('stage=initialize 結果 -1', true).kind, 'host-error');
	assert.equal(vstFailureGuidance('stage=load win32Error=126', true).kind, 'host-error');
	assert.equal(vstFailureGuidance('stage=classNotFound 列挙 0 クラス', true).kind, 'possible-authorization');
	assert.match(vstFailureGuidance('stage=classNotFound', true).text, /可能性/);
	assert.equal(vstFailureGuidance(null, false).kind, 'missing-class-id');
	assert.match(vstFailureGuidance(null, false).text, /認可の問題ではありません/);
});

test('rescan finds the same WaveShell inner plugin, never the first in the shell', () => {
	const catalog = [
		{name: 'AAA First', path: 'C:/VST3/WaveShell.vst3', classId: 'A'.repeat(32)},
		{name: 'CLA-76', path: 'C:/VST3/WaveShell.vst3', classId: 'B'.repeat(32)},
		{name: 'Broken', path: 'C:/VST3/WaveShell.vst3', classId: ''},
	];
	// Exact classId wins even when it is not first in the bundle.
	assert.equal(
		matchVstRescanEntry(catalog, {plugin: 'VST3:CLA-76', vstPath: 'C:/VST3/WaveShell.vst3', vstClassId: 'b'.repeat(32)}).name,
		'CLA-76',
	);
	// Stale/missing classId falls back to the exact name in the same shell.
	assert.equal(
		matchVstRescanEntry(catalog, {plugin: 'VST3:CLA-76', vstPath: 'C:/VST3/WaveShell.vst3'}).classId,
		'B'.repeat(32),
	);
	// Unknown plugin: no match (slot must stay unchanged), never AAA First.
	assert.equal(matchVstRescanEntry(catalog, {plugin: 'VST3:Nope', vstPath: 'C:/VST3/WaveShell.vst3'}), null);
	assert.equal(matchVstRescanEntry(catalog, {plugin: 'VST3:Broken', vstPath: 'C:/VST3/WaveShell.vst3'}), null);
	const panel = readHere('StudioPanel.tsx');
	assert.match(panel, /matchVstRescanEntry\(catalog, slot\)/);
	assert.doesNotMatch(panel, /catalog\.find\(\(entry\) => entry\.path === slot\.vstPath && entry\.classId\)/);
	// Saved state survives a same-class rescan.
	assert.match(panel, /vstState: sameClass \? slot\.vstState : undefined/);
	// classId-less scan rows cannot be assigned into a dead-end slot.
	assert.match(panel, /disabled=\{!vst\.classId\}/);
});

test('EQ graph is the summed biquad response, not a line joining points', () => {
	const peak = [{on: true, type: 1, freq: 1000, gain: 12, q: 1}];
	assert.ok(Math.abs(eqResponseDb(peak, 1000) - 12) < 0.5, `at f0: ${eqResponseDb(peak, 1000)}`);
	assert.ok(Math.abs(eqResponseDb(peak, 100)) < 1, 'far below f0 returns to ~0dB');
	assert.ok(Math.abs(eqResponseDb(peak, 10000)) < 1, 'far above f0 returns to ~0dB');
	const hp = [{on: true, type: 0, freq: 100, gain: 0, q: 0.707}];
	assert.ok(eqResponseDb(hp, 25) < -10, 'HP attenuates below cutoff');
	assert.ok(Math.abs(eqResponseDb(hp, 1000)) < 0.5, 'HP passes above cutoff');
	const off = [{on: false, type: 1, freq: 1000, gain: 12, q: 1}];
	assert.equal(eqResponseDb(off, 1000), 0, 'band off = flat');
	const panel = readHere('StudioPanel.tsx');
	assert.match(panel, /eqResponseDb\(eqBands, freq\)/);
	assert.match(panel, /plugin-popup\.eq-curve/);
	assert.match(panel, /plugin-popup\.eq-band-\$\{band\}/);
	assert.match(panel, /Shift\+click|shiftKey/);
	assert.match(panel, /ctrlKey/);
});

test('Dyn curve has a soft knee, gate range, and GR/IN vertical meters at 30FPS', () => {
	const comp = {kind: 'iCOMP', threshold: -18, ratio: 3, knee: 18};
	assert.equal(dynTransferDb(comp, -40), -40, 'below knee: unity');
	assert.ok(Math.abs(dynTransferDb(comp, 0) - (-18 + 18 / 3)) < 0.01, 'above knee: 1/ratio slope');
	const atThreshold = dynTransferDb(comp, -18);
	assert.ok(atThreshold < -18 && atThreshold > -20, `knee bends at threshold: ${atThreshold}`);
	const gate = {kind: 'iGATE', threshold: -40, range: -20, knee: 0};
	assert.equal(dynTransferDb(gate, -20), -20, 'gate open above threshold');
	assert.equal(dynTransferDb(gate, -50), -70, 'gate closed: input + range');
	const panel = readHere('StudioPanel.tsx');
	assert.match(panel, /dynTransferDb\(dynParams, inputDb\)/);
	assert.match(panel, /plugin-popup\.dyn-transfer/);
	assert.match(panel, /VerticalMeter label="GR"/);
	assert.match(panel, /VerticalMeter label="IN"/);
	assert.match(panel, /thresholdDb=\{threshold\}/);
	assert.match(panel, /METER_INTERVAL_MS/);
	// No generic slider list inside the plugin popup any more.
	const popup = panel.slice(panel.indexOf('const PluginPopup'), panel.indexOf('// PT send window'));
	assert.doesNotMatch(popup, /type="range"/);
	assert.doesNotMatch(popup, /PLUGIN_PARAMS\[slot\.plugin\] \?\? \[\]\)\.map/);
	assert.match(popup, /PluginKnob/);
	assert.match(popup, /plugin-popup\.polarity/);
});
