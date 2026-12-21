// 全部修正C (Discord/設定/デバッグ/削除残存) vs reference-parity audit
// f466233 + spec/instruction priority. Pins: Discord admin REST + context
// menus, layout variables, token delete + live settings reflection, dead
// settings removed, measured debug log with a recording side, single
// settings entry (audio/video/Discord), tray-storage removal residual 0,
// one-time legacy shortcut reset keeping PTT right-Ctrl, mobile entries
// and mixer/Discord toggle-close.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');
const S = 'fluxer_app/src/features/voice/studio2/';
const discordMode = read(`${S}DiscordMode.tsx`);
const discordSettings = read(`${S}DiscordSettingsTab.tsx`);
const discordApi = read(`${S}discordApi.ts`);
const debugSection = read(`${S}DebugLogSection.tsx`);
const debugLogger = read(`${S}debugLogger.ts`);
const studioSettings = read(`${S}studioSettings.ts`);
const userArea = read('fluxer_app/src/features/app/components/layout/UserArea.tsx');
const voiceVideoTab = read('fluxer_app/src/features/user/components/modals/tabs/VoiceVideoTab.tsx');
const constants = read('fluxer_app/src/features/user/components/settings_utils/SettingsConstants.tsx');

test('1 Discord admin REST: moderation, channel admin, invite, failure reason', () => {
	for (const fn of [
		'timeoutMember', 'kickMember', 'banMember', 'setMemberServerMute',
		'moveMemberToVoiceChannel', 'createGuildChannel', 'deleteChannel',
		'editChannel', 'setChannelSlowmode', 'createChannelInvite',
	]) assert.match(discordApi, new RegExp(`export (async )?function ${fn}|export const ${fn}`), fn);
	assert.match(discordApi, /communication_disabled_until/);
	assert.match(discordApi, /\/guilds\/\$\{guildId\}\/members\/\$\{userId\}/);
	assert.match(discordApi, /\/guilds\/\$\{guildId\}\/bans\/\$\{userId\}/);
	assert.match(discordApi, /mute/);
	assert.match(discordApi, /channel_id/);
	assert.match(discordApi, /rate_limit_per_user/);
	assert.match(discordApi, /\/channels\/\$\{channelId\}\/invites/);
	assert.match(discordApi, /Discord API \$\{res\.status\}/);
	assert.match(discordMode, /失敗: \$\{e instanceof Error/);
});

test('1 context menus: channel and user admin items wired to REST', () => {
	for (const label of ['チャンネルを作成', 'チャンネルを削除', '名前・トピックを編集', '低速モード', '招待を作成'])
		assert.ok(discordMode.includes(label), label);
	for (const label of ['タイムアウト', 'キック', 'BAN', 'サーバーミュート', 'ボイスチャンネルへ移動', 'ボイスから切断'])
		assert.ok(discordMode.includes(label), label);
	assert.match(discordMode, /channelMenuItems\(c\)/);
	assert.match(discordMode, /memberMenuItems\(m\)/);
});

test('1 Discord voice is shown as not connected, never as already sending', () => {
	assert.match(discordMode, /Discordボイス: 未接続/);
	assert.doesNotMatch(discordMode, /送信源はMaster OUTのみ/);
	assert.doesNotMatch(discordSettings, /送信は Master OUT のみ（変更不可）/);
	assert.match(discordSettings, /未接続/);
});

test('2 Discord dimensions use layout variables; self panel; category collapse', () => {
	// build31 NG: left column is drag-resizable (add30), default 320px =
	// --layout-sidebar-width 20rem, persisted in the profile.
	assert.match(discordMode, /discord\.mode\.sidebar-resize/);
	assert.match(discordMode, /width: sidebarWidth/);
	assert.match(discordMode, /var\(--layout-member-list-width\)/);
	assert.match(discordMode, /var\(--layout-header-height\)/);
	assert.doesNotMatch(discordMode, /width: 240|width: 232|height: 48, minHeight: 48/);
	assert.match(discordMode, /selfUser/);
	assert.match(discordMode, /discord\.mode\.user-panel\.self/);
	assert.match(discordMode, /collapsedCategories/);
	assert.match(discordMode, /aria-expanded=\{!collapsedCategories\.has\(c\.id\)\}/);
});

test('3 token delete, live reflection, dead settings removed, memo flush', () => {
	assert.match(discordSettings, /トークンを削除/);
	assert.match(studioSettings, /deleteDiscordToken/);
	assert.match(studioSettings, /subscribeStudioSettings/);
	assert.match(discordMode, /subscribeStudioSettings/);
	assert.match(discordSettings, /subscribeStudioSettings/);
	for (const dead of ['botDisplayName', 'serverDisplayName', 'dmSameServerOnly', 'receiveFollowOutputDevice']) {
		assert.doesNotMatch(discordSettings, new RegExp(dead), dead);
		assert.doesNotMatch(discordMode, new RegExp(dead), dead);
		assert.doesNotMatch(debugSection, new RegExp(dead), dead);
	}
	assert.match(studioSettings, /LEGACY_DEAD_DISCORD_KEYS/);
	assert.match(discordMode, /flushMemo/);
	assert.match(discordMode, /memoRef/);
});

test('4 debug log is measured: single logger, recording side, no fixed values', () => {
	assert.ok(debugLogger.length > 0, 'debugLogger.ts exists');
	assert.match(debugLogger, /export function recordDebugAction/);
	assert.match(debugLogger, /export function subscribeDebugLog/);
	assert.match(debugLogger, /installDebugActionRecorder/);
	assert.doesNotMatch(debugSection, /レベル: 入力 -∞ \/ Master -∞/);
	assert.doesNotMatch(debugSection, /'接続状態: 未接続'/);
	assert.doesNotMatch(debugSection, /'エラー: なし'/);
	assert.match(debugSection, /studioEngine\.peakDbfsStereo/);
	assert.match(debugSection, /studioEngine\.vstInsertStatus/);
	assert.match(debugSection, /MediaEngine\.connected/);
	assert.match(debugSection, /studioEngine\.lastError/);
	assert.match(debugSection, /subscribeDebugLog/);
	assert.match(discordMode, /recordDebugAction/);
	assert.match(userArea, /recordDebugAction|installDebugActionRecorder/);
});

test('5 settings single entry: no voice_video pill switcher, three tabs only', () => {
	assert.doesNotMatch(voiceVideoTab, /PANEL_TABS|panel-tab/);
	assert.doesNotMatch(constants, /type: 'voice_video'/);
	for (const t of ['audio_settings', 'video_settings', 'discord_settings'])
		assert.match(constants, new RegExp(`type: '${t}'`));
	const sections = read('fluxer_app/src/features/user/components/settings_utils/section_registry/VoiceVideoSections.ts');
	assert.doesNotMatch(sections, /tabType: 'voice_video'/);
	const index = read('fluxer_app/src/features/user/components/settings_utils/search_index/VoiceVideoIndex.ts');
	assert.doesNotMatch(index, /tabType: 'voice_video'/);
});

test('6 tray storage removed everywhere (residual 0 in owned surfaces)', () => {
	const files = [
		'fluxer_desktop/src/common/DesktopConfig.ts',
		'fluxer_desktop/src/common/Types.ts',
		'fluxer_desktop/src/main/IpcHandlers.ts',
		'fluxer_desktop/src/main/Window.ts',
		'fluxer_desktop/src/main/index.ts',
		'fluxer_desktop/src/main/DesktopDebugInfo.ts',
		'fluxer_desktop/src/main/WindowRendererLifecycle.ts',
		'fluxer_desktop/src/main/MainWindowClose.ts',
		'fluxer_app/src/types/electron.d.ts',
		'fluxer_app/src/features/user/components/modals/tabs/DesktopSettingsTab.tsx',
		'fluxer_app/src/features/user/components/settings_utils/search_index/DesktopSettingsIndex.ts',
		'fluxer_app/src/features/platform/state/LegacyAppStorageKeyMap.ts',
	];
	for (const f of files) assert.doesNotMatch(read(f), /minimizeToTray|closeToTray|MinimizeToTray|CloseToTray|minimize-to-tray|close-to-tray|keepInTray/, f);
});

test('6 one-time legacy shortcut reset keeps PTT right Ctrl', () => {
	const keybind = read('fluxer_app/src/features/input/state/InputKeybind.ts');
	assert.match(keybind, /LEGACY_SHORTCUT_RESET_KEY/);
	assert.match(keybind, /migrateLegacyShortcutReset/);
	assert.match(keybind, /ControlRight/);
	assert.match(keybind, /voice_push_to_talk/);
});

test('7 mobile entries and toggle-close for mixer/Discord buttons', () => {
	assert.match(userArea, /MobileStudioEntries|mobile-studio-entries/);
	assert.match(userArea, /setMixerOpen\(\(open\) => !open\)/);
	assert.match(userArea, /setDiscordModeOpen\(\(open\) => !open\)/);
	const mobile = userArea.slice(userArea.indexOf('MobileStudioEntries'));
	assert.match(mobile, /ミキサー/);
	assert.match(mobile, /Discord/);
	assert.match(mobile, /PTT/);
});
