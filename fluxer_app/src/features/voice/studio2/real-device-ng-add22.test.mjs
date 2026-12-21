// Real-device NG (build #29 io check, 2026-12-22 00:55 JST):
// 「ミキサーは下になったがドラッグによる画面比率の可変が効かない」
// 「各要素クリックできない」
// Root causes found by deep audit (not surface):
// 1. The sheet drag handle was a decorative aria-hidden div with no
//    pointer handler and no height state; sheet height was content
//    capped at a fixed 70dvh, so dragging could never change the ratio.
//    Strip content (~856px) + header/status exceeds 70dvh on a typical
//    window, so lower elements (fader bottom, mute/solo, name) sat below
//    the fold inside nested scroll areas.
// 2. Insert/send menus were absolutely positioned inside overflow
//    ancestors (sheet overflowY auto, strips overflowX auto => overflowY
//    computes to auto too), so menus were clipped and their items were
//    unreachable/unclickable, especially for lower slots.
// 3. Studio overlay z-indexes (900/950/2000/2100) sat far below the app
//    layer scale (modal 10000 / popout 15000 / overlay 40000), so app
//    layers could cover studio surfaces and intercept clicks; plugin
//    popup / send window were not portalled out of the strip.
// 4. The whole insert row was HTML5-draggable, so a mousedown on the
//    slot button started a row drag and swallowed the click.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');

const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
const discord = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');

test('sheet ratio math: drag position maps to a clamped ratio', async () => {
	const core = await import('./sheetCore.mjs');
	assert.equal(core.clampSheetRatio(undefined), 0.7, 'default ratio keeps the 70% sheet');
	assert.equal(core.clampSheetRatio(0.1), core.SHEET_RATIO_MIN);
	assert.equal(core.clampSheetRatio(2), core.SHEET_RATIO_MAX);
	// Pointer at 30% from top of a 1000px window => sheet occupies 70%.
	assert.ok(Math.abs(core.sheetRatioFromPointer(300, 1000, 32) - 0.7) < 1e-9);
	// Dragging to the very top stops below the native titlebar.
	assert.ok(core.sheetRatioFromPointer(0, 1000, 32) <= (1000 - 32) / 1000 + 1e-9);
	// Dragging below the bottom clamps to the minimum, never collapses.
	assert.equal(core.sheetRatioFromPointer(1200, 1000, 32), core.SHEET_RATIO_MIN);
	assert.equal(core.toggleSheetRatio(0.7), core.SHEET_RATIO_MAX);
	assert.equal(core.toggleSheetRatio(core.SHEET_RATIO_MAX), 0.7);
});

test('menu placement flips inside the viewport instead of clipping', async () => {
	const core = await import('./sheetCore.mjs');
	const below = core.menuPlacement({left: 100, top: 100, bottom: 118, right: 220}, {width: 200, height: 300}, {width: 1280, height: 800});
	assert.equal(below.top, 120);
	assert.equal(below.left, 100);
	const flipUp = core.menuPlacement({left: 1100, top: 700, bottom: 718, right: 1220}, {width: 200, height: 300}, {width: 1280, height: 800});
	assert.ok(flipUp.top + 300 <= 800, 'menu near the bottom opens upward');
	assert.ok(flipUp.left + 200 <= 1280, 'menu near the right edge shifts left');
	assert.ok(flipUp.top >= 32, 'menu never hides under the titlebar');
});

test('drag handle is wired: pointer drag, double-click toggle, keyboard, persisted ratio', () => {
	const overlay = panel.slice(panel.indexOf('StudioMixerOverlay'));
	assert.match(overlay, /sheetRatioFromPointer/, 'drag position drives the ratio');
	assert.match(overlay, /onPointerDown/, 'handle receives pointer drag');
	assert.match(overlay, /setPointerCapture|addEventListener\('pointermove'/, 'drag tracks outside the handle');
	assert.match(overlay, /onDoubleClick/, 'double-click toggles full/70%');
	assert.match(overlay, /role="slider"/, 'handle is an accessible slider, not aria-hidden decoration');
	assert.doesNotMatch(overlay, /margin: '2px auto 6px'/, 'old decorative-only handle is gone (pill now sits inside the slider)');
	assert.match(overlay, /mixerSheetRatio/, 'ratio persists in the single studio profile');
	assert.match(overlay, /updateStudioProfile/, 'persisted through the single profile owner');
	assert.match(overlay, /height: mixerHeight/, 'split pane height follows the ratio state (io build31)');
	assert.doesNotMatch(overlay, /maxHeight: 'min\(70dvh/, 'fixed 70dvh cap no longer pins the sheet');
});

test('insert/send menus portal to body with fixed placement (no overflow clipping)', () => {
	assert.match(panel, /menuPlacement\(/, 'menus are placed against the viewport');
	assert.match(panel, /voice\.studio2\.menu-backdrop/, 'outside click closes the menu');
	assert.doesNotMatch(panel, /position: 'absolute', left: 12, top: 19, zIndex: 50/, 'old clipped absolute menus are gone');
});

test('plugin popup and send window portal above mixer and settings modal', async () => {
	const core = await import('./sheetCore.mjs');
	assert.ok(core.STUDIO_Z.discord < core.STUDIO_Z.mixer, 'mixer above Discord mode');
	assert.ok(core.STUDIO_Z.mixer < 10000, 'settings modal (10000) stays above the mixer');
	assert.ok(core.STUDIO_Z.plugin > 10000, 'plugin editor above settings modal and mixer');
	assert.ok(core.STUDIO_Z.appPicker > core.STUDIO_Z.plugin, 'app-audio picker above plugin editor');
	assert.ok(core.STUDIO_Z.menu > core.STUDIO_Z.plugin, 'menus above popups');
	assert.match(panel, /STUDIO_Z\.plugin/, 'plugin popup uses the studio layer scale');
	assert.match(panel, /STUDIO_Z\.mixer/, 'mixer sheet uses the studio layer scale');
	assert.doesNotMatch(panel, /zIndex: 950/, 'old below-everything popup layer is gone');
	assert.doesNotMatch(panel, /zIndex: 2000/, 'old mixer layer is gone');
	assert.doesNotMatch(panel, /zIndex: 2100/, 'old picker layer is gone');
	assert.match(discord, /STUDIO_Z\.discord/, 'Discord mode uses the studio layer scale');
	assert.doesNotMatch(discord, /zIndex: 900/, 'old Discord layer is gone');
});

test('insert slot button click is not swallowed by row drag', () => {
	assert.doesNotMatch(panel, /key=\{index\}\s*\n\s*draggable/, 'whole insert row is no longer draggable');
	assert.match(panel, /insert-grip/, 'drag starts from a dedicated grip only');
	assert.match(panel, /onDrop=/, 'drop target stays on the row');
});

test('app-audio picker cannot stick disabled; discord menu stays in viewport', () => {
	assert.match(panel, /app-audio-picker\.cancel/, 'hung connect can be cancelled, buttons re-enable');
	assert.match(discord, /menuPlacement\(\{left: menu\.x/, 'discord context menu is clamped/flipped into the viewport');
});
