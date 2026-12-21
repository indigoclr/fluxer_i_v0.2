// Real-device NG additions (build #20 io check): mixer bottom sheet,
// screen-share audio toggle, profile-button PTT. Red before, green after.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');

test('mixer opens as a bottom sheet portalled to body (下部に出る)', () => {
	const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
	assert.match(panel, /createPortal/);
	assert.match(panel, /voice\.studio2\.mixer-overlay\.bottom-sheet/);
	assert.match(panel, /splitLayoutHeights/, 'io build31: 被さるシートでなく分割');
	assert.match(panel, /bottom: 0/);
});

test('screen share picker shows 音声共有 toggle wired to share settings', () => {
	const picker = read('fluxer_app/src/features/voice/components/modals/ScreenSharePickerModal.tsx');
	assert.match(picker, /音声共有/);
	assert.match(picker, /voice\.screen-share-picker-modal\.audio-share-toggle/);
	assert.match(picker, /shareDesktopAudio: checked/);
	assert.match(picker, /shareAppAudio: checked/);
	assert.match(picker, /muteStreamAudio: !checked/);
});

test('profile mic button toggles PTT enable, basic off (右Ctrl割当・ミュート表示なし)', () => {
	const area = read('fluxer_app/src/features/app/components/layout/UserArea.tsx');
	assert.match(area, /app\.user-area\.ptt-button/);
	assert.match(area, /onClick=\{handlePttToggle\}/);
	assert.match(area, /Keybind\.toggleTransmitMode\(\)/);
	assert.doesNotMatch(area, /toggleSelfMute|handlePttPress/);
	const keybind = read('fluxer_app/src/features/input/state/InputKeybind.ts');
	assert.match(keybind, /transmitMode: TransmitMode = 'voice_activity'/);
	assert.match(keybind, /code: 'ControlRight'/);
});
