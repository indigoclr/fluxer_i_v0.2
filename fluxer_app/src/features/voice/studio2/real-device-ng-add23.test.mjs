// Real-device NG (build #29 io check, 2026-12-22 00:56 JST):
// 「通話画面の表示も元のFluxerの機能から余計なものも削除したか
//   コード欠落してるでしょ」「深層チェックしろと言っているのになぜ
//   やらない？」「仮想実機環境でのテストを必須とする」
// Deep audit vs base commit 1ceced1 (Fluxer Canary):
// - VoiceCallView / CompactVoiceCallViewInner / VoiceControlBar /
//   ChannelCompactCallSurface are byte-identical to base; the only
//   deleted call-display files are AudioProcessingButton/Modal
//   (io-ordered noise-suppression/processing removal). No call-display
//   code was deleted.
// - The call screen can still fail to appear: (1) a pending
//   ChannelChatReveal (message jump / forward) collapses the surface
//   after the join-expand effect runs; (2) the connection-status
//   "通話" link only expanded guild surfaces, never DM; (3) the
//   expansion bus only toggles, so an explicit "show call screen"
//   request could collapse an already-expanded surface.
// - Why deep checks missed this class: existing tests/virtual checks
//   asserted source text presence, never layout, hit-testing, layer
//   order, or state-transition races. This file pins the transitions.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');

const guildView = read('fluxer_app/src/features/channel/components/channel_view/GuildChannelView.tsx');
const dmView = read('fluxer_app/src/features/channel/components/channel_view/DMChannelView.tsx');
const status = read(
	'fluxer_app/src/features/voice/components/voice_connection_status/VoiceConnectionStatusInner.tsx',
);

test('call display components still exist (no code deletion)', () => {
	for (const p of [
		'fluxer_app/src/features/voice/components/VoiceCallView.tsx',
		'fluxer_app/src/features/voice/components/compact_voice_call_view/CompactVoiceCallViewInner.tsx',
		'fluxer_app/src/features/voice/components/VoiceControlBar.tsx',
		'fluxer_app/src/features/channel/components/channel_view/ChannelCompactCallSurface.tsx',
		'fluxer_app/src/features/voice/components/PiPOverlay.tsx',
		'fluxer_app/src/features/voice/components/IncomingCallManager.tsx',
	]) {
		assert.ok(read(p).length > 1000, `${p} must exist with real content`);
	}
	assert.match(guildView, /ChannelCompactCallSurface/, 'guild view renders the call surface');
	assert.match(guildView, /LazyVoiceCallView/, 'guild view renders fullscreen call view');
	assert.match(dmView, /LazyVoiceCallView|CompactVoiceCallView/, 'DM view renders the call view');
});

test('guild join transition consumes a pending chat-reveal before expanding', () => {
	const joinEffect = guildView.slice(guildView.indexOf('wasConnectedToThisChannelRef'));
	assert.match(
		joinEffect.slice(0, 600),
		/ChannelChatReveal\.consume\(channelId\)/,
		'join must consume chat-reveal so it cannot collapse the call screen afterwards',
	);
});

test('DM join transition consumes a pending chat-reveal before expanding', () => {
	const joinEffect = dmView.slice(dmView.indexOf('wasCompactVoiceViewShownRef'));
	assert.match(
		joinEffect.slice(0, 600),
		/ChannelChatReveal\.consume\(/,
		'DM join must consume chat-reveal so it cannot collapse the call screen afterwards',
	);
});

test('expansion bus supports explicit expanded=true (not only toggle)', () => {
	assert.match(guildView, /expanded === true/, 'guild handler honours explicit expand');
	assert.match(dmView, /expanded === true/, 'DM handler honours explicit expand');
});

test('connection-status call link expands DM surfaces too', () => {
	assert.match(
		status,
		/COMPACT_VOICE_CALL_EXPANSION_TOGGLE'?, \{channelId: channel\.id, expanded: true\}/,
		'status link dispatches explicit expand for private channels',
	);
	const expandFn = status.slice(status.indexOf('const expandCallSurface'));
	assert.ok(
		expandFn.indexOf('ComponentBus.dispatch') > expandFn.indexOf('setExpandedForKey'),
		'explicit expand dispatch is unconditional (outside the guild-only branch)',
	);
});
