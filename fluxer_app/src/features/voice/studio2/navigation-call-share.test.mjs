// SPDX-License-Identifier: AGPL-3.0-or-later
// Real-device NG (2026-12-21): memo/DM/channels inaccessible, joining a
// call showed no call screen, share could not be confirmed. Source-level
// regression tests in the studio2 style (run from repo root).
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
const root = process.cwd();
const read = (p) => readFileSync(join(root, p), 'utf8');

test('sidebar voice join navigates to the channel and expands the call surface', () => {
	const item = read('fluxer_app/src/features/app/components/layout/ChannelItem.tsx');
	assert.match(item, /joinVoiceAndShowCall/);
	const join = item.slice(item.indexOf('const joinVoiceAndShowCall'), item.indexOf('const handleSelect'));
	assert.match(join, /setExpandedForKey\(getGuildVoiceCallExpansionKey\(channel\.id\), true\)/);
	assert.match(join, /startVoiceConnection\(options\)/);
	assert.match(join, /navigateToChannel\(\)/);
	// Both single-click and double-click join paths show the call screen.
	assert.match(item, /joinVoiceAndShowCall\(\);\s*\n\s*return;/);
	assert.match(item, /joinVoiceAndShowCall\(\{skipConfirm: true\}\)/);
});

test('guild and DM call surfaces expand once on the join transition', () => {
	const guild = read('fluxer_app/src/features/channel/components/channel_view/GuildChannelView.tsx');
	assert.match(guild, /wasConnectedToThisChannelRef/);
	assert.match(guild, /isConnectedToThisChannel && !wasConnectedToThisChannelRef\.current/);
	assert.match(guild, /setVoiceTextCallExpandedForLayout\(true\)/);
	const dm = read('fluxer_app/src/features/channel/components/channel_view/DMChannelView.tsx');
	assert.match(dm, /wasCompactVoiceViewShownRef/);
	assert.match(dm, /showCompactVoiceView && !wasCompactVoiceViewShownRef\.current/);
	assert.match(dm, /setCompactCallExpanded\(true\)/);
});

test('accepting an incoming call lands on the DM call screen', () => {
	const manager = read('fluxer_app/src/features/voice/components/IncomingCallManager.tsx');
	const accept = manager.slice(manager.indexOf('const handleAccept'), manager.indexOf('const handleDecline'));
	assert.match(accept, /CallCommands\.joinCall\(channelId\)/);
	assert.match(accept, /RouterUtils\.transitionTo\(Routes\.dmChannel\(channelId\)\)/);
});

test('share confirmation derives from real publish state on every surface', () => {
	for (const p of [
		'fluxer_app/src/features/user/components/modals/tabs/VoiceVideoTab.tsx',
		'fluxer_app/src/features/voice/studio2/DiscordMode.tsx',
	]) {
		const src = read(p);
		assert.match(src, /isScreenShareEnabled/, p);
		assert.match(src, /getSelfStream\(\)/, p);
		assert.match(src, /共有中/, p);
		assert.match(src, /未共有/, p);
	}
	// io 2026-12-22: 左枠プロフィール上の通話・チャット・共有表記は不要。
	// 本体・配線ごと除去し残存ゼロを機械確認する。
	const status = read('fluxer_app/src/features/voice/components/voice_connection_status/VoiceConnectionStatusInner.tsx');
	assert.doesNotMatch(status, /call-chat-row|call-link|chat-link|share-status-link|expandCallSurface|isSharingScreen/);
	assert.doesNotMatch(status, /通話: |未共有|画面・音声共有中/);
	const tab = read('fluxer_app/src/features/user/components/modals/tabs/VoiceVideoTab.tsx');
	// No local-only share status that resets on remount.
	assert.doesNotMatch(tab, /useState\('未共有/);
	assert.match(tab, /disabled=\{!isSharing\}/);
});

test('Discord mode portals out of UserArea stacking/inert/visibility confinement', () => {
	const mode = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');
	assert.match(mode, /createPortal\(screen, document\.body\)/);
	assert.match(mode, /zIndex: STUDIO_Z\.discord/, 'Discord layer on the studio scale (add22), below settings modal');
	assert.match(mode, /top: 'var\(--native-titlebar-height, 32px\)'/);
	// Esc must not close the mode under any open modal (settings/share picker).
	assert.match(mode, /e\.key === 'Escape' && !Modal\.hasModalOfModalType\('user-settings'\) && !Modal\.hasModalOpen\(\)/);
});

test('Discord mode: personal memo, every channel type, forum threads', () => {
	const mode = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');
	assert.match(mode, /個人メモ/);
	assert.match(mode, /personalMemo/);
	assert.match(mode, /discord\.mode\.channels\.personal-memo/);
	for (const t of ['TEXT: 0', 'VOICE: 2', 'CATEGORY: 4', 'ANNOUNCEMENT: 5', 'STAGE: 13', 'FORUM: 15', 'MEDIA: 16']) {
		assert.ok(mode.includes(t), t);
	}
	// build32: active + archived(期限切れ) both, via discordUiCore paths.
	assert.match(mode, /discordThreadListPaths\(guildId, c\.id\)/);
	const core = read('fluxer_app/src/features/voice/studio2/discordUiCore.mjs');
	assert.match(core, /threads\/active/);
	assert.match(core, /threads\/archived\/public/);
	assert.match(mode, /discord\.mode\.channels\.category/);
});

test('Discord mode: full call screen with share controls, no stale chat underneath', () => {
	const mode = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');
	assert.match(mode, /kind: 'call'/);
	assert.match(mode, /discord\.mode\.call-panel\.share-status/);
	assert.match(mode, /openScreenSharePickerModal/);
	assert.match(mode, /startConfiguredSoundOnlyShare/);
	assert.match(mode, /setScreenShareEnabled\(false\)/);
	assert.match(mode, /チャットに戻る/);
	// Send is gated to the chat view only.
	assert.match(mode, /view\.kind !== 'chat'/);
});

test('Discord mode: race guard, IME-safe send, clamped context menu, token row only when disconnected', () => {
	const mode = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');
	assert.match(mode, /requestSeqRef/);
	assert.match(mode, /isCurrentSeq\(seq\)/);
	assert.match(mode, /!e\.nativeEvent\.isComposing/);
	assert.match(mode, /window\.innerWidth - 196/);
	// build32 io: token entry also when guilds show but token is
	// missing/invalid; reconnect/disconnect moved to the header right
	// end (status notation removed), not the profile panel.
	assert.match(mode, /shouldShowDiscordTokenEntry\(guilds\.length, currentToken\(\), tokenAuthFailed\)/);
	assert.match(mode, /discord\.mode\.header\.reconnect/);
	assert.match(mode, /discord\.mode\.header\.disconnect/);
	assert.doesNotMatch(mode, /discord\.mode\.user-panel\.reconnect/);
});

test('Fluxer home button never routes to a stale DM; not-found views offer recovery', () => {
	const button = read('fluxer_app/src/features/app/components/layout/sidebar_nav/FluxerButton.tsx');
	assert.match(button, /Channels\.getChannel\(selectedChannel\)/);
	assert.match(button, /selected\?\.isPrivate\(\)/);
	const layout = read('fluxer_app/src/features/channel/components/ChannelLayout.tsx');
	assert.match(layout, /channel-not-found-recovery/);
	const dm = read('fluxer_app/src/features/channel/components/channel_view/DMChannelView.tsx');
	assert.match(dm, /not-found-recovery/);
	assert.match(dm, /RouterUtils\.transitionTo\(Routes\.ME\)/);
});
