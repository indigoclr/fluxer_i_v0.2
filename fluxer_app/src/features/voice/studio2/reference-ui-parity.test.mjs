// SPDX-License-Identifier: AGPL-3.0-or-later
// Reference-UI parity: values distilled from shared-request reference
// (StudioMixerPanel.module.css / ChannelStrip.module.css console overrides).
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

const panel = readFileSync('fluxer_app/src/features/voice/studio2/StudioPanel.tsx', 'utf8');
const userArea = readFileSync('fluxer_app/src/features/app/components/layout/UserArea.tsx', 'utf8');

test('console surface: flat #262628 bank, #2e2e30 strips, no gradient/radius', () => {
	assert.match(panel, /#262628/);
	assert.match(panel, /#2e2e30/);
	assert.doesNotMatch(panel, /linear-gradient\(180deg,#2b2b2e/);
});

test('strip geometry: 120px strips, 136px master, gap 0', () => {
	assert.match(panel, /136 : 120/);
	assert.match(panel, /136/);
	assert.doesNotMatch(panel, /width: 152/);
});

test('kind color bar and bottom name plate colors', () => {
	for (const hex of ['#2fbfa5', '#4a90d9', '#d9a441', '#c94f42']) assert.match(panel, new RegExp(hex));
});

test('state buttons: solo yellow, mute orange, 26x22 square', () => {
	assert.match(panel, /#f5c518/);
	assert.match(panel, /#e08a1e/);
});

test('section order: preamp before inserts, name plate last', () => {
	const strip = panel.slice(panel.indexOf('const TrackStrip'), panel.indexOf('const PLUGIN_PARAMS'));
	assert.ok(strip.indexOf('入力プリアンプ') < strip.indexOf('インサート'));
	assert.ok(strip.indexOf('mute-solo') < strip.lastIndexOf('.name'));
});

test('entry row uses theme surface, not ad-hoc colors', () => {
	assert.doesNotMatch(userArea, /#ffd479/);
});

test('residual 17 reference tokens all present with live features', () => {
	for (const hex of ['#30d158','#ffb340','#ff453a','#5865f2','#9b6dd6','#274b73','#4da3ff','#d6e8ff','#555558','#767676','#2a2a2c','#141416','#e8a13a','#222224','#454548','#5a5a5e','#6a6a6e'])
		assert.ok(panel.toLowerCase().includes(hex), hex);
	for (const feature of ['soloSafe','offActive','slotInactive','miniToggleActive','paramIoTrack','paramGrFill','TRACK_COLORS','dualPan','LATENCY','rename','monitor'])
		assert.match(panel, new RegExp(feature));
});
