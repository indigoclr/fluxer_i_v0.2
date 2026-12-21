// Real-device NG addition: 設定でビデオ設定が開けない. Entry matrix for
// video_settings must resolve at every hop (sidebar label, tab component,
// section registry ids matching rendered section ids, search index, deep
// link, panel switcher), and the camera/device section must be fault
// isolated so a media enumeration render failure cannot take the whole
// video tab down with it.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

const constants = read('fluxer_app/src/features/user/components/settings_utils/SettingsConstants.tsx');
const desktopTabs = read('fluxer_app/src/features/user/components/settings_utils/DesktopSettingsTabs.ts');
const allRenderer = read('fluxer_app/src/features/app/components/dialogs/components/AllSettingsRenderer.tsx');
const sections = read(
	'fluxer_app/src/features/user/components/settings_utils/section_registry/VoiceVideoSections.ts',
);
const searchIndex = read('fluxer_app/src/features/user/components/settings_utils/search_index/VoiceVideoIndex.ts');
const deepLinks = read('fluxer_app/src/features/user/components/settings_utils/UserSettingsDeepLinks.ts');
const voiceVideoTab = read('fluxer_app/src/features/user/components/modals/tabs/VoiceVideoTab.tsx');
const commands = read('fluxer_app/src/features/user/commands/UserSettingsModalCommands.tsx');

test('video settings resolves in sidebar, component registry, opener and deep link', () => {
	assert.match(constants, /type: 'video_settings',\s*\n\s*category: 'app_settings',\s*\n\s*label: 'ビデオ設定'/);
	assert.match(desktopTabs, /video_settings: VideoSettingsInlineContent/);
	assert.match(allRenderer, /video_settings: VideoSettingsInlineContent/);
	assert.match(commands, /'video_settings'/);
	assert.match(deepLinks, /'video_settings',/);
});

test('registered video section ids match the rendered section ids', () => {
	const registered = [...sections.matchAll(/id: '([^']+)',\s*\n\s*tabType: 'video_settings'/g)].map((m) => m[1]);
	assert.ok(registered.length >= 2, `video_settings sections registered: ${registered}`);
	for (const id of registered) {
		assert.match(
			voiceVideoTab,
			new RegExp(`<SettingsSection\\s+id="${id}"\\s+tabType="video_settings"`),
			`rendered SettingsSection id="${id}" tabType="video_settings"`,
		);
	}
});

test('settings search index can find and open video settings', () => {
	assert.match(searchIndex, /tabType: 'video_settings'/);
	assert.match(searchIndex, /ビデオ設定/);
});

test('camera section is fault isolated; share controls stay reachable', () => {
	assert.match(voiceVideoTab, /AppErrorBoundary/);
	assert.match(voiceVideoTab, /ビデオ設定を開けませんでした/);
	// Share section renders before (and outside) the isolated camera section.
	const panel = voiceVideoTab.slice(voiceVideoTab.indexOf('const VideoSettingsPanel'));
	assert.ok(panel.indexOf('画面共有・音声共有') < panel.indexOf('<AppErrorBoundary'));
});

test('no panel switcher (single settings entry) and share controls have no stale-state traps', () => {
	// 全部修正C: the voice_video pill switcher was a duplicate entry and
	// is removed; audio/video/Discord tabs are the only entries.
	assert.doesNotMatch(voiceVideoTab, /PANEL_TABS|panel-tab/);
	assert.doesNotMatch(voiceVideoTab, /fontWeight: 600,\s*\n\s*color: 'inherit',\s*\n\s*fontWeight:/);
	// Share controls use the real publish flows; stop goes through the
	// media engine instead of a local capture handle.
	assert.match(voiceVideoTab, /startConfiguredSoundOnlyShare/);
	assert.match(voiceVideoTab, /MediaEngine\.setScreenShareEnabled\(false\)/);
});
