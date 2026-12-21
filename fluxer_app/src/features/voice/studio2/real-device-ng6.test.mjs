// Real-device NG6 + portable bundle (build #20 io check). Red before, green after.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');

test('portable: workflow ships .portable marker, protocol registry skipped', () => {
	const wf = read('.github/workflows/fluxer-i-build.yaml');
	assert.match(wf, /win-unpacked\/\.portable/);
	const dl = read('fluxer_desktop/src/main/DeepLinks.ts');
	assert.match(dl, /isPortableMode\(\)/);
	assert.match(dl, /app\.isPackaged && !isPortableMode\(\)/);
});

test('discord token persisted and shared settings<->mode, auto-connect', () => {
	const tab = read('fluxer_app/src/features/voice/studio2/DiscordSettingsTab.tsx');
	const mode = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');
	assert.match(tab, /botToken/);
	assert.doesNotMatch(tab, /保存・表示しません|離れると消えます/);
	assert.match(mode, /loadSavedToken/);
	assert.match(mode, /saveToken/);
	assert.match(mode, /void connect\(\)/);
	assert.doesNotMatch(mode, /保存しません/);
});

test('discord channel access: sorted channels, API error detail', () => {
	const mode = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');
	assert.match(mode, /position/);
	assert.match(read('fluxer_app/src/features/voice/studio2/discordApi.ts'), /403/);
});

test('IN selector lists real input/output devices and wires capture', () => {
	const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
	assert.match(panel, /enumerateDevices/);
	assert.match(panel, /audiooutput/);
	assert.match(panel, /出力デバイス（ループバック）/);
	assert.match(panel, /connectInputDevice/);
	const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
	assert.match(engine, /connectInputDevice/);
	assert.match(engine, /deviceId: \{exact:/);
});

test('VST3: desktop scan of standard folders, real names in insert menu', () => {
	const scan = read('fluxer_desktop/src/main/Vst3Scan.ts');
	assert.match(scan, /CommonProgramFiles/);
	assert.match(scan, /\.vst3/);
	assert.match(read('fluxer_desktop/src/main/IpcHandlers.ts'), /registerVst3ScanHandlers/);
	assert.match(read('fluxer_desktop/src/preload/index.ts'), /scanVst3Plugins/);
	const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
	assert.match(panel, /scanVst3Plugins/);
	assert.match(panel, /VST3:\$\{vst\.name\}/);
});

test('plugin editor is a popup, not an inline panel', () => {
	const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
	assert.match(panel, /PluginPopup/);
	assert.match(panel, /voice\.studio2\.plugin-popup/);
	assert.doesNotMatch(panel, /<PluginEditor/);
	assert.match(panel, /setPluginPopup\(index\)/);
});
