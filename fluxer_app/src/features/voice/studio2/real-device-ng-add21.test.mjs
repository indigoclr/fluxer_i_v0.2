// SPDX-License-Identifier: AGPL-3.0-or-later
// 14保留未閉 (2026-12-21 23:13 JST io追加): チャット機能もFluxer準拠
// （チャットの編集やコピー等）。
// Root causes pinned here: DiscordMode messages had a single コピー
// context item only — no edit/delete/reply/reaction/pin/copy-link at
// all — and the main-process Discord proxy accepted GET/POST only, so
// PATCH (edit) / DELETE (delete, unpin, remove reaction) / PUT (pin,
// add reaction) were physically impossible even if the UI existed.
// Fluxer message actions (MessageActionMenu) enumerated: addReaction,
// viewReactions, removeAllReactions, markUnread, reply, forward,
// crosspost, createThread, edit, endPoll, pin, bookmark,
// suppressEmbeds, delete, copyMessageLink, copyMessage, speak,
// copyMessageId, debug, report. Discord bot REST supports: reaction
// add/remove-own, reply (message_reference), thread from message,
// edit own, pin/unpin, suppress embeds own, delete, copy text/link/ID
// (local), speak (local TTS). Forward/crosspost (announcement only)/
// bookmark/markUnread/report/debug have no bot-REST equivalent and are
// separated explicitly in the correspondence table, not faked.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {
	applyReactionToggle,
	discordMessageLink,
	messageActionsFor,
} from './discordUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const readHere = (p) => readFileSync(join(here, p), 'utf8');
const readRepo = (p) => readFileSync(join(here, '../../../../..', p), 'utf8');

test('Fluxer message action set: own vs other, guild vs DM', () => {
	const own = messageActionsFor({isOwn: true, isDm: false, pinned: false, hasEmbeds: true, embedsSuppressed: false});
	assert.deepEqual(own, [
		'addReaction', 'reply', 'createThread', 'edit', 'pin', 'suppressEmbeds',
		'delete', 'copyLink', 'copyText', 'speak', 'copyId',
	]);
	const other = messageActionsFor({isOwn: false, isDm: false, pinned: true, hasEmbeds: true, embedsSuppressed: false});
	// Edit/suppress are own-only in both Fluxer and Discord REST.
	assert.ok(!other.includes('edit') && !other.includes('suppressEmbeds'));
	assert.ok(other.includes('unpin') && other.includes('delete') && other.includes('reply'));
	const dm = messageActionsFor({isOwn: true, isDm: true, pinned: false, hasEmbeds: false, embedsSuppressed: false});
	// No threads/pin-management differences hidden: thread is guild-only,
	// suppress only when embeds exist.
	assert.ok(!dm.includes('createThread') && !dm.includes('suppressEmbeds'));
	assert.ok(dm.includes('edit') && dm.includes('copyText'));
	const suppressed = messageActionsFor({isOwn: true, isDm: false, pinned: false, hasEmbeds: true, embedsSuppressed: true});
	assert.ok(suppressed.includes('unsuppressEmbeds'));
});

test('copy link / reaction toggle known-signal model', () => {
	assert.equal(
		discordMessageLink('111', '222', '333'),
		'https://discord.com/channels/111/222/333',
	);
	assert.equal(
		discordMessageLink(null, '222', '333'),
		'https://discord.com/channels/@me/222/333',
	);
	const before = [{emoji: {name: '👍'}, count: 2, me: false}];
	const added = applyReactionToggle(before, '👍', false);
	assert.deepEqual(added, [{emoji: {name: '👍'}, count: 3, me: true}]);
	assert.deepEqual(applyReactionToggle(added, '👍', true), [{emoji: {name: '👍'}, count: 2, me: false}]);
	// Removing the last own reaction drops the chip entirely.
	assert.deepEqual(applyReactionToggle([{emoji: {name: '❤️'}, count: 1, me: true}], '❤️', true), []);
	// New emoji creates a chip.
	assert.deepEqual(applyReactionToggle([], '🎉', false), [{emoji: {name: '🎉'}, count: 1, me: true}]);
});

test('proxy allows PATCH/PUT/DELETE (edit/delete/reaction/pin were impossible)', () => {
	const proxy = readRepo('fluxer_desktop/src/main/DiscordApiProxy.ts');
	assert.match(proxy, /'GET', 'POST', 'PATCH', 'PUT', 'DELETE'/);
	assert.doesNotMatch(proxy, /req\.method === 'POST' \? 'POST' : 'GET'/);
});

test('DiscordMode wires edit/copy/reply/reaction/pin/delete to real REST', () => {
	const mode = readHere('DiscordMode.tsx');
	// Edit own: PATCH + inline editor (Enter save / Esc cancel), ↑ edits last own.
	assert.match(mode, /method: 'PATCH'/);
	assert.match(mode, /discord\.mode\.chat\.message\.edit-input/);
	assert.match(mode, /ArrowUp/);
	// Delete / pin / reaction removal use DELETE, pin/reaction add use PUT.
	assert.match(mode, /method: 'DELETE'/);
	assert.match(mode, /'PUT'/);
	assert.match(mode, /\/reactions\//);
	assert.match(mode, /\/pins\//);
	// Reply via message_reference with a cancel banner above the input.
	assert.match(mode, /message_reference/);
	assert.match(mode, /discord\.mode\.chat\.reply-banner/);
	// Copy text / link / ID with visible feedback, speak locally.
	assert.match(mode, /メッセージをコピー/);
	assert.match(mode, /メッセージリンクをコピー/);
	assert.match(mode, /メッセージIDをコピー/);
	assert.match(mode, /speechSynthesis/);
	// Hover action bar (Fluxer MessageActionBar: react / reply / more)
	// and reaction chips that toggle.
	assert.match(mode, /discord\.mode\.chat\.message\.actions/);
	assert.match(mode, /discord\.mode\.chat\.message\.reaction/);
	// Thread from message (guild), suppress embeds own.
	assert.match(mode, /\/threads/);
	assert.match(mode, /SUPPRESS_EMBEDS|flags:.*4|4.*flags/);
	// The old single-item コピー-only menu is gone.
	assert.doesNotMatch(mode, /\{label: 'コピー', run:/);
});
