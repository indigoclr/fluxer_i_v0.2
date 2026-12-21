import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

// 全部修正C: tray storage (close/minimize to tray) is removed entirely —
// body, persisted keys, IPC, settings UI and search index — not merely
// forced off. Residual references must stay at zero.
const TRAY_STORAGE = /minimizeToTray|closeToTray|MinimizeToTray|CloseToTray|minimize-to-tray|close-to-tray|keepInTray/;

test('tray storage settings do not exist in config/types/IPC', () => {
	for (const f of [
		'fluxer_desktop/src/common/DesktopConfig.ts',
		'fluxer_desktop/src/common/Types.ts',
		'fluxer_desktop/src/main/IpcHandlers.ts',
		'fluxer_desktop/src/main/Window.ts',
		'fluxer_desktop/src/main/index.ts',
		'fluxer_desktop/src/main/MainWindowClose.ts',
		'fluxer_app/src/types/electron.d.ts',
	]) assert.doesNotMatch(read(f), TRAY_STORAGE, f);
});

test('settings UI and search index have no tray-storage entries', () => {
	const tab = read('fluxer_app/src/features/user/components/modals/tabs/DesktopSettingsTab.tsx');
	assert.doesNotMatch(tab, /Minimize to tray|Minimize to menu bar|Close to tray|Close to menu bar/);
	const index = read('fluxer_app/src/features/user/components/settings_utils/search_index/DesktopSettingsIndex.ts');
	assert.doesNotMatch(index, TRAY_STORAGE);
});
