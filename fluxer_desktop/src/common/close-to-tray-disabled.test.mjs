import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('close-to-tray default is disabled', () => {
	const config = read('fluxer_desktop/src/common/DesktopConfig.ts');
	assert.match(config, /closeToTray: false,/);
	assert.doesNotMatch(config, /closeToTray: true,/);
});

test('normalize forces closeToTray false regardless of persisted value', () => {
	const config = read('fluxer_desktop/src/common/DesktopConfig.ts');
	// Persisted true from an existing install must not re-enable tray storage.
	assert.match(config, /normalized\.closeToTray = false;/);
	const normalizeBody = config.slice(config.indexOf('function normalizeDesktopWindowBehaviorSettings'));
	assert.doesNotMatch(normalizeBody, /closeToTray: firstBoolean/);
});

test('settings UI has no close-to-tray toggle (visible chain matches actual)', () => {
	const tab = read('fluxer_app/src/features/user/components/modals/tabs/DesktopSettingsTab.tsx');
	assert.doesNotMatch(tab, /Close to tray|Close to menu bar/);
	assert.doesNotMatch(tab, /closeToTray: value/);
	// Minimize-to-tray is a separate behavior and stays.
	assert.match(tab, /Minimize to tray/);
});

test('close handler only hides for tray when closeToTray setting is on', () => {
	const win = read('fluxer_desktop/src/main/Window.ts');
	assert.match(win, /settings\.showTrayIcon && settings\.closeToTray/);
	const index = read('fluxer_desktop/src/main/index.ts');
	assert.match(index, /settings\.showTrayIcon && settings\.closeToTray/);
});
