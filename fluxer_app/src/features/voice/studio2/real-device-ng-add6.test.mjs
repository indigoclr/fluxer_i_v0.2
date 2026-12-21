// Real-device NG addition 6: send assignment follows Pro Tools grammar.
// Empty slot -> assignment menu (Bus); No Send heads the assigned menu;
// assigning shows a send fader starting silent; assigned name -> send
// window (level/pan/pre-post/mute); Ctrl/Cmd-click toggles send mute;
// destination, level, mute and pre/post are visible on the strip.
//
// Signal proof: the real graph needs an AudioContext (unavailable under
// node --test), so the send rules are pure functions exported from
// engine.ts between [send-pure] markers. This test extracts that exact
// block, imports it (Node type stripping), and drives known signals
// through it: pre vs post vs mute vs No Send must differ as specified.
// The graph wiring that consumes these rules (tap/gain/panner/Bus
// connect-disconnect in applyConfigs) and the UI grammar are pinned by
// source assertions, since neither can execute without a browser.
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

const pureBlock = engine.match(/\/\/ \[send-pure:start\][\s\S]*?\/\/ \[send-pure:end\]/)?.[0];
assert.ok(pureBlock, 'engine.ts keeps the [send-pure] block');
const purePath = join(mkdtempSync(join(tmpdir(), 'studio2-send-')), 'send-pure.mts');
writeFileSync(purePath, pureBlock);
const S = await import(pathToFileURL(purePath).href);

const assigned = (patch = {}) => ({dest: 'bus', levelDb: 0, pan: 0, preFader: false, muted: false, ...patch});
const amp = (slot, patch = {}) =>
	S.sendSignalAmplitude({slot, kind: 'fixed-mono', inputAmplitude: 0.5, faderDb: 0, trackAudible: true, ...patch});

test('known signal: post-fader send follows fader and track mute/solo', () => {
	assert.equal(amp(assigned()), 0.5); // unity send, unity fader
	assert.ok(Math.abs(amp(assigned(), {faderDb: -20}) - 0.05) < 1e-9);
	assert.equal(amp(assigned(), {trackAudible: false}), 0); // track muted / soloed out
	assert.equal(amp(assigned({levelDb: -60})), 0); // newly assigned starts silent
	assert.ok(Math.abs(amp(assigned({levelDb: -20})) - 0.05) < 1e-9);
});

test('known signal: pre-fader send ignores fader and track mute, not its own mute', () => {
	const pre = assigned({preFader: true});
	assert.equal(amp(pre, {faderDb: -60}), 0.5);
	assert.equal(amp(pre, {trackAudible: false}), 0.5);
	assert.equal(amp(assigned({preFader: true, muted: true})), 0);
});

test('known signal: No Send, send mute and track-off are silent; Bus/Master cannot send', () => {
	assert.equal(amp(S.emptySendSlot()), 0);
	assert.equal(amp(assigned({muted: true})), 0);
	assert.equal(amp(assigned({preFader: true}), {trackOff: true}), 0);
	assert.equal(amp(assigned(), {kind: 'bus'}), 0); // self-feedback guard
	assert.equal(amp(assigned(), {kind: 'master'}), 0);
	assert.equal(S.sendTapPoint(assigned({preFader: true}), 'extra-stereo'), 'pre');
	assert.equal(S.sendTapPoint(assigned(), 'extra-stereo'), 'post');
	assert.equal(S.sendTapPoint(S.emptySendSlot(), 'extra-stereo'), null);
});

test('legacy profile migrates to slot A post-fader; -60 stays unassigned', () => {
	const migrated = S.normalizeSends(undefined, {sendToBusDb: -12, sendBypassBus: true});
	assert.equal(migrated.length, 5);
	assert.deepEqual(migrated[0], {dest: 'bus', levelDb: -12, pan: 0, preFader: false, muted: true});
	assert.ok(migrated.slice(1).every((slot) => slot.dest === null));
	assert.ok(S.normalizeSends(undefined, {sendToBusDb: -60}).every((slot) => slot.dest === null));
	assert.ok(S.normalizeSends(undefined, undefined).every((slot) => slot.dest === null));
	// Current shape wins over legacy keys and is clamped to A-E valid slots.
	const current = S.normalizeSends([{dest: 'bus', levelDb: 99, pan: -99, preFader: true, muted: false}, {dest: 'nope'}], {sendToBusDb: -6});
	assert.deepEqual(current[0], {dest: 'bus', levelDb: 12, pan: -50, preFader: true, muted: false});
	assert.equal(current[1].dest, null);
	assert.equal(current.length, 5);
});

test('engine graph rewires per-slot tap/gain/panner to the Bus in applyConfigs', () => {
	assert.match(engine, /sends: Array<SendSlotConfig>/);
	assert.doesNotMatch(engine, /sendBus/);
	// Pre taps insertOut, post taps muteGain; No Send disconnects both ends.
	assert.match(engine, /tapPoint === 'pre' \? n\.insertOut : tapPoint === 'post' \? n\.muteGain : null/);
	assert.match(engine, /node\.tap\.disconnect\(node\.gain\)/);
	assert.match(engine, /node\.panner\.connect\(this\.busInput\)/);
	assert.match(engine, /node\.panner\.disconnect\(this\.busInput\)/);
	assert.match(engine, /node\.gain\.gain\.value = sendGainValue\(slot, cfg\.kind, cfg\.off === true\)/);
	assert.match(engine, /node\.panner\.pan\.value/);
	// Dispose releases the send nodes too.
	assert.match(engine, /\.\.\.n\.sends\.flatMap/);
	// Legacy keys are dropped by the current-shape filter, read only to migrate.
	assert.match(engine, /sends: normalizeSends\(saved\.sends, saved as/);
});

test('panel PT send grammar: menu, No Send first, silent assign, window, modifier mute', () => {
	assert.match(panel, /sends: Array<SendSlotConfig>/);
	assert.doesNotMatch(panel, /割り当て解除（-∞）|割り当て（初期値）/);
	// Empty slot opens the assignment menu; Bus is the destination.
	assert.match(panel, /send-empty-well-/);
	assert.match(panel, /割当メニュー/);
	// No Send heads the assigned menu (rendered before the Bus entry).
	const menu = panel.slice(panel.indexOf('send-menu-'));
	assert.ok(menu.indexOf('No Send（解除）') < menu.indexOf('✓ '), 'No Send precedes Bus in the menu');
	// Assigning starts silent with post-fader defaults; fader appears inline.
	assert.match(panel, /setSend\(index, \{dest: 'bus', levelDb: -60, pan: 0, preFader: false, muted: false\}\)/);
	assert.match(panel, /send-fader-/);
	// Assigned name opens the send window with level/pan/pre-post/mute.
	assert.match(panel, /setSendWindow\(index\)/);
	assert.match(panel, /voice\.studio2\.send-window\.level/);
	assert.match(panel, /voice\.studio2\.send-window\.pan/);
	assert.match(panel, /voice\.studio2\.send-window\.pre-post/);
	assert.match(panel, /voice\.studio2\.send-window\.mute/);
	// Ctrl/Cmd-click on the assigned name toggles send mute.
	assert.match(panel, /assigned && \(event\.ctrlKey \|\| event\.metaKey\)\) \{\s*setSend\(index, \{muted: !slot\.muted\}\)/);
	// Strip row shows destination, level, pre/post and mute state.
	assert.match(panel, /slot\.preFader \? 'pre' : 'post'/);
	assert.match(panel, /formatDb\(slot\.levelDb\)/);
	// Alt reset and Shift fine adjustment stay on the send fader.
	assert.match(panel, /step=\{fineStep \? 0\.1 : 1\}[\s\S]*?send-fader-/);
	// Bus strip cannot take sends (self-feedback guard), Master unchanged.
	assert.match(panel, /Bus自身へはセンド割当不可/);
	assert.match(panel, /Master OUT のみ/);
	// Legacy profile migrates in the panel load path too.
	assert.match(panel, /sends: normalizeSends\(saved\.sends, saved as/);
});
