// PTT SE: generated tone on press/release in and out of call, selected
// output only, never into the transmit/mixer path. Tray-close confirmed
// by io on real device must stay reflected (closeToTray forced false).
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', '..');
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(src, p), 'utf8');

test('single shared PTT tone player routes to selected output only', () => {
	const p = 'features/voice/engine/PushToTalkSound.ts';
	assert.equal(existsSync(join(src, p)), true);
	const sound = read(p);
	assert.match(sound, /playPushToTalkTone/);
	assert.match(sound, /880/);
	assert.match(sound, /660/);
	// Shared context is resumed (call-time suspended contexts stay silent
	// otherwise) and routed to the selected output device.
	assert.match(sound, /resume\(\)/);
	assert.match(sound, /getOutputDeviceId/);
	assert.match(sound, /setSinkId/);
	assert.match(sound, /ctx\.destination/);
	// Never into mixer/publish/transmit graph.
	assert.doesNotMatch(sound, /MediaStreamDestination|createMediaStreamDestination|publish|mixerMaster|processor/i);
});

test('keybind path (right Ctrl) sounds on press and release', () => {
	const handlers = read('features/app/keybindings/keybind_manager/handlers/defaultHandlers.ts');
	assert.match(handlers, /playPushToTalkTone\(true\)/);
	assert.match(handlers, /playPushToTalkTone\(false\)/);
	// Both PTT actions wired.
	assert.equal((handlers.match(/playPushToTalkTone\(true\)/g) ?? []).length, 2);
	assert.equal((handlers.match(/playPushToTalkTone\(false\)/g) ?? []).length, 2);
});

test('profile button toggles PTT enable, SE only from keybind while effective', () => {
	const userArea = read('features/app/components/layout/UserArea.tsx');
	assert.match(userArea, /Keybind\.toggleTransmitMode\(\)/);
	assert.doesNotMatch(userArea, /playPushToTalkTone/);
	assert.doesNotMatch(userArea, /new window\.AudioContext/);
	const panel = read('features/voice/studio2/StudioPanel.tsx');
	assert.doesNotMatch(panel, /tone\(880\)|tone\(660\)|new window\.AudioContext/);
});

test('tray storage removed entirely (io real-device confirmed, residual 0)', () => {
	const config = readFileSync(join(root, 'fluxer_desktop/src/common/DesktopConfig.ts'), 'utf8');
	assert.doesNotMatch(config, /minimizeToTray|closeToTray/);
});
