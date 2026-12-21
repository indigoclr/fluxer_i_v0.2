// Real-device NG (build at 87fdeae io check): (1) mixer display position
// unchanged - the 92vh centred card filled the window instead of reading
// as a bottom sheet; (2) app-audio selection screen missing - studio
// connectAppAudio called bare getDisplayMedia with no DesktopSourceIntent
// (picker hook cancels intent-less requests) and no native-audio arm, and
// the main-process gate rejected display-media unless the view held the
// call lease, so outside a call no selection screen could ever appear;
// (3) separate-output (extra-stereo) track gets no audio - same bare
// capture returned video-only (main returns {video} only; audio arrives
// via the armed NativeAudioCaptureBridge substitution), attachInputStream
// stopped the video track which triggers the bridge cleanup and kills the
// native audio, and a stream connected to the preview graph was never
// reattached when the publish graph replaced it. PTT on/off sound passed
// on device and must not regress (guarded below by source contract).
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');

const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
const helper = read('fluxer_app/src/features/voice/utils/AppAudioCapture.ts');
const registry = read('fluxer_desktop/src/main/AccountViewRegistry.ts');
const picker = read('fluxer_app/src/features/voice/components/modals/ScreenSharePickerModal.tsx');
const flows = read('fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareLiveKitFlows.ts');

test('mixer overlay is a true bottom sheet, not a 92vh centred card', () => {
	const overlay = panel.slice(panel.indexOf('StudioMixerOverlay'));
	assert.match(overlay, /voice\.studio2\.mixer-overlay\.bottom-sheet/);
	assert.match(overlay, /alignItems: 'flex-end'/);
	assert.match(overlay, /bottom: 0/);
	assert.match(overlay, /width: '100%'/, 'sheet spans the window width, docked to the bottom edge');
	assert.match(overlay, /height: `min\(\$\{ratio \* 100\}dvh/, 'sheet height follows the draggable ratio (default 70%, add22); chat stays visible above');
	assert.doesNotMatch(overlay, /92vh/, 'old near-fullscreen height made position look unchanged');
	assert.doesNotMatch(overlay, /min\(100vw, 980px\)/, 'old centred card width');
	assert.match(overlay, /voice\.studio2\.mixer-overlay\.drag-handle/);
	assert.match(overlay, /linear-gradient\(to top, rgba\(0,0,0,0\.45\)/, 'backdrop separates sheet from the app above');
	assert.match(overlay, /pointerEvents: 'none'/, 'add17: sheet must not block call/chat behind it');
	assert.match(overlay, /pointerEvents: 'auto'/);
});

test('app-audio capture arms native audio and sets source intent before getDisplayMedia', () => {
	assert.ok(helper.length > 0, 'shared AppAudioCapture helper exists');
	assert.match(helper, /armNativeAudioForNextCapture\(resolvedSourceId\)/, 'window/app: per-process native audio arm');
	assert.match(helper, /armNativeSystemAudioForNextCapture\(/, 'screen/output: system loopback arm');
	assert.match(helper, /setDesktopSourceIntent\(\{sourceId, includeAudio: false\}\)/);
	assert.match(helper, /clearDesktopSourceIntent\(\)/);
	assert.match(helper, /getDisplayMedia\(\{video: true, audio: true\}\)/);
	// The bridge cleanup is patched onto the video track stop; stopping it
	// kills the substituted native audio track. Keep it alive, disabled.
	assert.match(helper, /track\.enabled = false/);
	assert.doesNotMatch(helper, /getVideoTracks\(\)\.forEach\(\(track\) => track\.stop\(\)\)/);
	assert.match(helper, /getAudioTracks\(\)\.length === 0/, 'video-only result is an error, never silent');
});

test('studio engine and sound-only share use the helper, never bare getDisplayMedia', () => {
	assert.doesNotMatch(engine, /navigator\.mediaDevices\.getDisplayMedia/, 'bare capture = no picker, no audio');
	assert.match(engine, /captureAppAudioStream\(sourceId\)/);
	assert.match(engine, /captureSystemAudioStream\(/);
	assert.doesNotMatch(flows, /navigator\.mediaDevices\.getDisplayMedia\(\{\s*video: true,\s*audio:/, 'sound-only output/app used bare capture');
	assert.match(flows, /captureAppAudioStream\(soundOnly\.appSourceId\)/);
	assert.match(flows, /captureSystemAudioStream\(/);
	assert.doesNotMatch(flows, /displayStream\.getVideoTracks\(\)\.forEach\(\(track\) => track\.stop\(\)\)/);
});

test('mixer IN app-audio opens a selection screen listing desktop sources', () => {
	assert.match(panel, /voice\.studio2\.app-audio-picker/, 'selection screen component');
	assert.match(panel, /getDesktopSources\(\['window', 'screen'\]\)/);
	assert.match(panel, /connectAppAudio\(source \? source\.id : null\)/, 'chosen app/window source reaches the engine');
	assert.match(panel, /onRequestAppAudio/, 'IN selector app-audio choice opens the picker instead of bare capture');
	assert.match(panel, /setAppAudioPickerOpen\(true\)/);
});

test('screen-share audio tab passes the chosen app source id, not just its name', () => {
	assert.match(picker, /appSourceId: soundSourceKind === 'app' \? soundAppSourceId \|\| undefined : undefined/);
	assert.match(picker, /value=\{src\.id\}/, 'app option value is the desktop source id');
});

test('main-process display-media gate allows the active view when no call lease is held', () => {
	assert.match(
		registry,
		/entry === this\.active && \(this\.lease\.holderViewId\(\) === null \|\| this\.lease\.holderViewId\(\) === entry\.viewId\)/,
		'mixer preview outside a call must be able to show the app-audio selection screen; other-account/background views stay blocked',
	);
});

test('extra-stereo stream survives preview -> publish graph replacement', () => {
	assert.match(engine, /attachedGraph/, 'facade remembers which graph each input stream feeds');
	assert.match(engine, /syncInputStreamsToLiveGraph\(\)/, 'reattach on graph replacement');
	assert.doesNotMatch(engine, /stream\.getVideoTracks\(\)\.forEach\(\(t\) => t\.stop\(\)\)/, 'stopping video kills native audio bridge');
});

test('PTT on/off sound path is untouched by this fix (passed on device)', () => {
	const keybind = read('fluxer_app/src/features/input/state/InputKeybind.ts');
	assert.match(keybind, /code: 'ControlRight'/);
	const area = read('fluxer_app/src/features/app/components/layout/UserArea.tsx');
	assert.match(area, /app\.user-area\.ptt-button/);
	assert.match(area, /Keybind\.toggleTransmitMode\(\)/);
});
