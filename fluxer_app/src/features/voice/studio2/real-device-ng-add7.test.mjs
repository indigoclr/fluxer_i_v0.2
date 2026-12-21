// Real-device NG additions 7-11: stereo meter L/R, Master stereo pan,
// output-preamp removal, meter 30 FPS fixed + peak hold infinity seconds
// (Pro Tools Peak Hold Infinite, finalized 2026-12-21), Discord-mode settings must
// not bounce back to the Fluxer side.
//
// Signal proof: engine.ts [meter-pure] block is extracted and executed
// with known L/R signals. Graph/UI wiring is pinned by source assertions
// (AudioContext/DOM unavailable under node --test).
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
const core = read('fluxer_app/src/features/voice/studio2/core.mjs');
const userArea = read('fluxer_app/src/features/app/components/layout/UserArea.tsx');
const discordMode = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');

const pureBlock = engine.match(/\/\/ \[meter-pure:start\][\s\S]*?\/\/ \[meter-pure:end\]/)?.[0];
assert.ok(pureBlock, 'engine.ts keeps the [meter-pure] block');
const purePath = join(mkdtempSync(join(tmpdir(), 'studio2-meter-')), 'meter-pure.mts');
writeFileSync(purePath, pureBlock);
const M = await import(pathToFileURL(purePath).href);

test('known signal: stereo meter reads L and R separately', () => {
	const leftOnly = M.stereoPeakDbfs([0.5, -0.5], [0, 0]);
	assert.ok(Math.abs(leftOnly.left - -6.0206) < 0.001);
	assert.equal(leftOnly.right, -Infinity);
	const rightHot = M.stereoPeakDbfs([0.25], [1]);
	assert.ok(Math.abs(rightHot.left - -12.0412) < 0.001);
	assert.equal(rightHot.right, 0);
	// Mono fold-down would hide the difference; L/R must not be averaged.
	assert.notEqual(leftOnly.left, leftOnly.right);
});

test('meter is 30 FPS fixed and peak hold is infinity seconds', () => {
	assert.equal(M.METER_FPS, 30);
	assert.ok(Math.abs(M.METER_INTERVAL_MS - 1000 / 30) < 1e-9);
	assert.equal(M.PEAK_HOLD_SECONDS, Infinity);
	// Held peak never decays with time; only a louder peak replaces it.
	let held = M.updatePeakHold(-Infinity, -12);
	held = M.updatePeakHold(held, -30);
	assert.equal(held, -12);
	held = M.updatePeakHold(held, -3);
	assert.equal(held, -3);
	// Panel drives the meter at exactly that interval (not 100ms/10fps).
	assert.match(panel, /METER_INTERVAL_MS/);
	assert.doesNotMatch(panel, /\}, 100\);/);
	// Finalized per 08 Pro Tools Peak Hold material (2026-12-21).
	assert.match(engine, /Pro Tools Peak Hold "Infinite"/);
});

test('engine meters each channel with its own analyser tap', () => {
	assert.match(engine, /meterSplitter/);
	assert.match(engine, /analyserLeft/);
	assert.match(engine, /analyserRight/);
	assert.match(engine, /peakDbfsStereo\(trackId: string\)/);
	assert.match(engine, /stereoPeakDbfs\(/);
});

test('panel shows L/R meters on stereo tracks, single on fixed mono', () => {
	assert.match(panel, /side: 'left'/);
	assert.match(panel, /side: 'right'/);
	assert.match(panel, /meter-\$\{bar\.side\}/);
	assert.match(panel, /track\.kind !== 'fixed-mono'/);
	assert.match(panel, /peakHold/);
});

test('Master pan is stereo dual pan in UI and engine', () => {
	assert.match(panel, /track\.kind === 'extra-stereo' \|\| track\.kind === 'bus' \|\| track\.kind === 'master'/);
	assert.match(engine, /cfg\.kind === 'extra-stereo' \|\| cfg\.kind === 'bus' \|\| cfg\.kind === 'master'/);
});

test('output preamp is removed from display, wiring, storage and core', () => {
	for (const src of [engine, panel, core]) {
		assert.doesNotMatch(src, /outputPreamp|outPreamp|output-preamp|OUT PRE/);
	}
	// Input preamp stays.
	assert.match(panel, /inputPreampPercent/);
	assert.match(engine, /inputPreampPercent/);
	// Pan nodes feed mute directly (no gain stage in between).
	assert.match(engine, /n\.panLeftNode\.connect\(n\.muteGain\)/);
	assert.match(engine, /n\.panRightNode\.connect\(n\.muteGain\)/);
});

test('Discord-mode settings opens without closing Discord mode', () => {
	assert.doesNotMatch(userArea, /onOpenSettings=\{\(\) => \{ setDiscordModeOpen\(false\)/);
	assert.match(userArea, /onOpenSettings=\{\(\) => openStudioSettingsModal\('discord_settings'\)\}/);
	assert.match(discordMode, /hasModalOfModalType\('user-settings'\)/);
});
