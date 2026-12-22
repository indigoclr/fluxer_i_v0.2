// io追加全部 (2026-12-21 21:33): always-on mixer, EQ III/Dyn III 30FPS,
// PTT default off + profile toggle + SE only while PTT effective,
// call/chat clickable to DM, Discord token persistence, sound-only share
// frame, plugin params audible+persisted, external VST authorization/bridge.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const hereRead = (p) => readFileSync(join(here, p), 'utf8');

test('mixer is always in path: no enable/disable concept or bypass anywhere', () => {
	const engine = hereRead('engine.ts');
	const panel = hereRead('StudioPanel.tsx');
	const processor = read('fluxer_app/src/features/voice/utils/VoiceInputProcessor.ts');
	for (const [name, src] of [['engine', engine], ['panel', panel], ['processor', processor]]) {
		assert.doesNotMatch(src, /mixerEnabled|isStudioMixerEnabled|setStudioMixerEnabled|onStudioMixerEnabledChange|mixerBypassGain|applyMixerRouting/, name);
		assert.doesNotMatch(src, /エンジン開始|エンジン停止|直接マイク送信|ミキサーを有効/, name);
	}
	assert.match(processor, /graph\.output\.connect\(this\.mixer\.inputNode\('fixed-mono'\)\)/);
	assert.match(processor, /this\.mixer\.masterOut\.connect\(this\.destination\)/);
	assert.match(processor, /setMixerOwnsInputVolume\(true\)/);
	// Panel auto-starts the preview graph; app audio is never disabled by an engine toggle.
	assert.match(panel, /studioEngine\.acquirePreview\(tracksRef\.current\)/);
	assert.doesNotMatch(panel, /disabled=\{!engineOn\}/);
});

test('PTT basic off, profile button toggles enable, SE only while PTT effective', () => {
	const keybind = read('fluxer_app/src/features/input/state/InputKeybind.ts');
	assert.match(keybind, /transmitMode: TransmitMode = 'voice_activity'/);
	const userArea = read('fluxer_app/src/features/app/components/layout/UserArea.tsx');
	assert.match(userArea, /Keybind\.toggleTransmitMode\(\)/);
	assert.match(userArea, /PTT有効\/無効切替/);
	assert.doesNotMatch(userArea, /handlePttPress|handlePttRelease|pressHoldSource\('voice_push_to_talk', 'user-area-ptt-button'\)/);
	assert.doesNotMatch(userArea, /playPushToTalkTone/);
	const handlers = read('fluxer_app/src/features/app/keybindings/keybind_manager/handlers/defaultHandlers.ts');
	// Release tone only when PTT is still effective; press already gated.
	assert.match(handlers, /if \(Keybind\.isPushToTalkEffective\(\)\) \{\s*playPushToTalkTone\(false\)/);
});

test('built-in plugins: EQ III / Dyn III dynamic UI at 30FPS, every param wired + persisted', () => {
	const panel = hereRead('StudioPanel.tsx');
	const engine = hereRead('engine.ts');
	assert.match(panel, /EQ III|Dyn III/);
	assert.match(panel, /data-flx="voice\.studio2\.plugin-popup\.eq-graph"/);
	assert.match(panel, /data-flx="voice\.studio2\.plugin-popup\.dyn-curve"/);
	assert.match(panel, /METER_INTERVAL_MS/);
	assert.match(panel, /plugin-popup\.gr-meter/);
	assert.match(panel, /plugin-popup\.io-meter/);
	for (const id of ['inputGain', 'outputGain', 'polarity', 's1q', 's2q', 's3q', 's1type', 's2type', 's3type', 's1on', 's2on', 's3on', 'knee', 'range']) {
		assert.ok(panel.includes(`'${id}'`) || engine.includes(`'${id}'`), id);
		assert.ok(engine.includes(`param('${id}'`), `engine wires ${id}`);
	}
	// Persistence goes through the shared profile updater (never clobbers token/tracks).
	assert.match(panel, /updateStudioProfile/);
	assert.match(engine, /export function updateStudioProfile/);
	assert.match(engine, /insertMetrics\(/);
});

test('Discord token persists via shared profile updater and auto-connects', () => {
	for (const f of ['DiscordSettingsTab.tsx', 'DiscordMode.tsx', 'StudioPanel.tsx']) {
		const src = hereRead(f);
		// Token persistence goes through studioSettings (shared profile
		// updater underneath); other surfaces use it directly.
		assert.match(src, /updateStudioProfile|loadStudioProfile|saveDiscordToken|loadDiscordSettings/, f);
		assert.doesNotMatch(src, /const STUDIO_PROFILE_STORAGE_KEY = 'studio2-profile-v1'/, f);
	}
	const mode = hereRead('DiscordMode.tsx');
	assert.match(mode, /loadDiscordSettings|loadStudioProfile/);
	assert.match(hereRead('studioSettings.ts'), /botToken/);
	// DM chat transition + voice display exist in Discord mode.
	assert.match(mode, /\/users\/@me\/channels/);
	assert.match(mode, /通話/);
	assert.match(mode, /チャット/);
});

test('left-frame call/chat/share labels removed, DM rows navigate', () => {
	// io 2026-12-22: 左枠プロフィール上の通話・チャット・共有表記は不要（本体除去）。
	const status = read('fluxer_app/src/features/voice/components/voice_connection_status/VoiceConnectionStatusInner.tsx');
	assert.doesNotMatch(status, /call-chat-row|share-status-link|通話: |未共有/);
	assert.match(status, /channelRoute/);
	const dmItem = read('fluxer_app/src/features/channel/components/direct_message/DMListItem.tsx');
	assert.match(dmItem, /onClick=\{handleNavigate\}/);
	assert.match(dmItem, /pointerEvents: 'auto'|cursor: 'pointer'/);
});

test('sound-only share is a separate frame with input/output/app selection and black Sound Only video', () => {
	const picker = read('fluxer_app/src/features/voice/components/modals/ScreenSharePickerModal.tsx');
	assert.match(picker, /'audio'/);
	assert.match(picker, /音声共有/);
	assert.match(picker, /共有入力/);
	assert.match(picker, /共有出力/);
	assert.match(picker, /アプリ音声/);
	const flow = read('fluxer_app/src/features/voice/utils/ScreenShareStartFlow.ts');
	assert.match(flow, /startConfiguredSoundOnlyShare/);
	const flows = read('fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareLiveKitFlows.ts');
	assert.match(flows, /Sound Only/);
	assert.match(flows, /captureStream\(/);
	assert.match(flows, /startSoundOnlyShare/);
});

test('external VST: authorization recovery, rescan/retry, bridge order + sample rate + state race guard', () => {
	const panel = hereRead('StudioPanel.tsx');
	assert.match(panel, /再スキャン/);
	assert.match(panel, /再試行/);
	// Licence guidance lives in pluginUiCore (possibility only, add19).
	assert.match(hereRead('pluginUiCore.mjs'), /Waves Central|iLok/);
	// classId-less rows are scan failures, not assignable plugins (add19).
	assert.match(panel, /disabled=\{!vst\.classId\}/);
	const engine = hereRead('engine.ts');
	assert.match(engine, /sampleRate: this\.ctx\.sampleRate/);
	assert.match(engine, /vstClassId === runtime\.classId|classId.*state/i);
	const worklet = hereRead('vst3Insert.worklet.js');
	assert.match(worklet, /seq/);
	assert.match(worklet, /underrun|overrun|dropped/i);
	const host = read('fluxer_desktop/native/vst3-host/src/vst3.rs');
	assert.match(host, /message_query_interface|query_interface.*attribute/i);
	const lib = read('fluxer_desktop/native/vst3-host/src/lib.rs');
	assert.match(lib, /LoadLibraryExW|LOAD_LIBRARY_SEARCH/);
	assert.match(lib, /GetLastError|last_os_error/);
});
