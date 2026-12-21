// Visible-entry proof: the six studio entries must be reachable from normal
// startup main screen / settings sidebar with plain visible labels, not only
// wired in registries. Source-level assertions (red before, green after).
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', '..');
const read = (p) => readFileSync(join(src, p), 'utf8');

test('main screen user area has a visible mixer entry button', () => {
	const userArea = read('features/app/components/layout/UserArea.tsx');
	assert.match(userArea, /ミキサー/);
	assert.match(userArea, /studio-mixer-button/);
	assert.match(userArea, /Discordモード/);
	assert.match(userArea, /開発用デバッグログ/);
	assert.match(userArea, /openStudioSettingsModal\('discord_settings'\)/);
});

test('settings sidebar tab labels are plain visible strings', () => {
	const constants = read('features/user/components/settings_utils/SettingsConstants.tsx');
	for (const label of ['オーディオ設定', 'ビデオ設定', 'Discord設定']) {
		assert.match(constants, new RegExp(`label: '${label}'`));
	}
});

test('studio settings opener exists for all three tabs', () => {
	const commands = read('features/user/commands/UserSettingsModalCommands.tsx');
	assert.match(commands, /openStudioSettingsModal/);
	for (const tab of ['audio_settings', 'video_settings', 'discord_settings']) {
		assert.match(commands, new RegExp(tab));
	}
});

test('mixer panel shows plugin editors and live PTT indicator', () => {
	const panel = read('features/voice/studio2/StudioPanel.tsx');
	for (const text of ['iEQ', 'iGATE', 'iCOMP', 'iLIMIT', 'ControlRight', 'PTT']) {
		assert.match(panel, new RegExp(text));
	}
	assert.match(panel, /プラグイン編集/);
});

test('video panel shows share controls', () => {
	const tab = read('features/user/components/modals/tabs/VoiceVideoTab.tsx');
	for (const text of ['画面共有', '音声共有', '範囲共有', 'アプリ音声']) {
		assert.match(tab, new RegExp(text));
	}
});

test('discord panel shows server/channel/DM/voice sections', () => {
	const discord = read('features/voice/studio2/DiscordSettingsTab.tsx');
	for (const text of ['サーバー', 'チャンネル', 'DM', 'ボイス', 'Master OUT']) {
		assert.match(discord, new RegExp(text));
	}
});

test('debug log entry visible with copy-all', () => {
	const debug = read('features/voice/studio2/DebugLogSection.tsx');
	assert.match(debug, /全てコピー/);
});
