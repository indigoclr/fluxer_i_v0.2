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
	assert.match(panel, /alignItems: 'flex-end'/);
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

test('profile mic button is PTT hold (右Ctrl既定・生成トーン・ミュート表示なし)', () => {
	const area = read('fluxer_app/src/features/app/components/layout/UserArea.tsx');
	assert.match(area, /app\.user-area\.ptt-button/);
	assert.match(area, /onPointerDown=\{handlePttPress\}/);
	assert.match(area, /onPointerUp=\{handlePttRelease\}/);
	assert.match(area, /pressHoldSource\('voice_push_to_talk', 'user-area-ptt-button'\)/);
	assert.match(area, /applyPushToTalkHold\(true\)/);
	assert.match(area, /applyPushToTalkHold\(false\)/);
	assert.doesNotMatch(area, /toggleSelfMute/);
	const keybind = read('fluxer_app/src/features/input/state/InputKeybind.ts');
	assert.match(keybind, /transmitMode: TransmitMode = 'voice_push_to_talk'/);
	assert.match(keybind, /code: 'ControlRight'/);
});
