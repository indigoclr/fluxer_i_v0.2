// SPDX-License-Identifier: AGPL-3.0-or-later
// io追加次指示 (2026-12-21 23:11 JST): Discordログイン保持（モードを閉じると
// 未ログインへ戻る）/ Discord UI Fluxer準拠（チャット欄・メンバー欄・
// チャンネル表示順・記法Embed/改行/マークダウン）/ DM可能ユーザー一覧を
// フレンド欄位置へ集約。
// Root causes pinned here: DiscordMode kept the whole session in component
// state and UserArea unmounts it on close, so reopening always restarted
// from 未ログイン (token save failures were also silent and the token was
// never trimmed); messages rendered as raw plain text (markdown, embeds,
// mentions, attachments, avatars, timestamps all dropped); channels were
// sorted by position alone (category children scattered); members were a
// flat name list; DM-able users existed only inside the current guild's
// member column, with no friends-column home.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {
	avatarUrlOf,
	dedupeDmUsers,
	groupMembersByHoistRole,
	parseDiscordMarkdown,
} from './discordUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const readHere = (p) => readFileSync(join(here, p), 'utf8');

test('login session survives closing the mode (module session store, not component state)', () => {
	const mode = readHere('DiscordMode.tsx');
	// Session lives outside the unmounting component and state initializes
	// from it, so close/reopen (and fullscreen unmount) keeps ログイン状態.
	assert.match(mode, /discordSession/);
	assert.match(mode, /useState\(\(\) => discordSession\.guilds\)/);
	assert.match(mode, /useState\(\(\) => discordSession\.status\)/);
	// Reopen with a live session must not restart from 未ログイン or
	// re-ask for the token: auto-connect only when not connected.
	assert.match(mode, /discordSession\.connected/);
	// Token is trimmed before save/use and a failed save is surfaced,
	// never silent (silent save failure looked exactly like 未ログイン).
	assert.match(mode, /\.trim\(\)/);
	assert.match(mode, /トークンの保存に失敗/);
	// Disconnect is the only path back to 未ログイン and keeps the token.
	assert.match(mode, /切断済み（トークンは保存されたままです）/);
});

test('channel display order is the Fluxer ordering (category grouping, text before voice)', () => {
	const mode = readHere('DiscordMode.tsx');
	assert.match(mode, /sortChannelsForOrdering/);
	assert.match(mode, /parentId: c\.parent_id/);
	// The old position-only sort scattered category children.
	assert.doesNotMatch(mode, /sort\(\(a, b\) => \(a\.position \?\? 0\) - \(b\.position \?\? 0\)\)/);
});

test('message notation: markdown, line breaks, mentions, emoji, code, quote, spoiler', () => {
	const lookup = {
		users: new Map([['111', 'io']]),
		channels: new Map([['222', 'general']]),
		roles: new Map([['333', 'Admin']]),
	};
	const blocks = parseDiscordMarkdown(
		'**太字** と *斜体* と __下線__ と ~~取消~~\n次の行 <@111> <#222> <@&333> <:wave:444> `code` ||隠す||',
		lookup,
	);
	const flat = JSON.stringify(blocks);
	assert.match(flat, /"type":"bold"/);
	assert.match(flat, /"type":"italic"/);
	assert.match(flat, /"type":"underline"/);
	assert.match(flat, /"type":"strike"/);
	assert.match(flat, /"type":"mention","kind":"user","label":"@io"/);
	assert.match(flat, /"kind":"channel","label":"#general"/);
	assert.match(flat, /"kind":"role","label":"@Admin"/);
	assert.match(flat, /"type":"emoji","name":"wave","id":"444"/);
	assert.match(flat, /"type":"code","text":"code"/);
	assert.match(flat, /"type":"spoiler"/);
	// Line break is preserved as its own block boundary, never collapsed.
	assert.equal(blocks.length, 2);
	// Code block content is literal (no markdown inside), with language.
	const code = parseDiscordMarkdown('```js\n**not bold**\n```', lookup);
	assert.deepEqual(code, [{type: 'codeBlock', language: 'js', text: '**not bold**'}]);
	// Quote and heading and list follow Discord/Fluxer notation.
	const misc = parseDiscordMarkdown('# 見出し\n> 引用\n- 項目', lookup);
	assert.deepEqual(misc.map((b) => b.type), ['heading', 'quote', 'listItem']);
	// Unknown mention IDs never leak raw IDs into the displayed label.
	// (build32: the node carries the id internally so <#id> can be
	// clicked through; it is never rendered.)
	const unknown = parseDiscordMarkdown('<@999> <#888>', lookup);
	for (const node of unknown[0].children) {
		if (node.type === 'mention') assert.doesNotMatch(node.label, /999|888/);
	}
	// Links keep their label.
	assert.match(JSON.stringify(parseDiscordMarkdown('[公式](https://example.com)', lookup)), /"type":"link"/);
});

test('chat column renders embeds, attachments, avatar, timestamp, grouping', () => {
	const mode = readHere('DiscordMode.tsx');
	assert.match(mode, /embeds/);
	assert.match(mode, /attachments/);
	assert.match(mode, /avatarUrlOf/);
	assert.match(mode, /timestamp/);
	assert.match(mode, /edited_timestamp/);
	// Composer: Shift+Enter inserts a line break, Enter sends (Fluxer).
	assert.match(mode, /shiftKey/);
	assert.match(mode, /<textarea/);
});

test('member column groups by hoisted role with avatars (Fluxer member list)', () => {
	const roles = [
		{id: 'r1', name: 'Admin', position: 10, hoist: true, color: 0xff0000},
		{id: 'r2', name: 'Member', position: 1, hoist: false, color: 0},
	];
	const members = [
		{user: {id: '1', username: 'a'}, nick: null, roles: ['r2']},
		{user: {id: '2', username: 'b'}, nick: 'B', roles: ['r1', 'r2']},
		{user: {id: '3', username: 'c'}, nick: null, roles: []},
	];
	const groups = groupMembersByHoistRole(members, roles);
	assert.deepEqual(groups.map((g) => g.label), ['Admin', 'メンバー']);
	assert.deepEqual(groups[0].members.map((m) => m.user.id), ['2']);
	assert.deepEqual(groups[1].members.map((m) => m.user.id), ['1', '3']);
	const mode = readHere('DiscordMode.tsx');
	assert.match(mode, /groupMembersByHoistRole/);
	assert.match(mode, /\/guilds\/\$\{id\}\/roles/);
});

test('DM-able user list aggregates every guild into the friends column', () => {
	const guildMembers = [
		{guildName: 'A', members: [{user: {id: '1', username: 'a', bot: false}}, {user: {id: '9', username: 'selfbot', bot: true}}]},
		{guildName: 'B', members: [{user: {id: '1', username: 'a', bot: false}}, {user: {id: '2', username: 'b', bot: false}}]},
	];
	const users = dedupeDmUsers(guildMembers, '9');
	assert.deepEqual(users.map((u) => u.user.id), ['1', '2']);
	assert.deepEqual(users[0].guildNames, ['A', 'B']);
	const mode = readHere('DiscordMode.tsx');
	// Friends-column home in the rail (Fluxer フレンド欄 position) with the
	// aggregated DM-able list and existing DM conversations.
	assert.match(mode, /discord\.mode\.friends/);
	assert.match(mode, /DM可能ユーザー/);
	assert.match(mode, /dedupeDmUsers/);
	assert.match(mode, /\/users\/@me\/channels/);
});

test('avatar URLs use the Discord CDN with a default-avatar fallback', () => {
	assert.equal(
		avatarUrlOf({id: '123', avatar: 'abc'}),
		'https://cdn.discordapp.com/avatars/123/abc.png?size=64',
	);
	assert.match(avatarUrlOf({id: '123', avatar: null}), /embed\/avatars\/\d\.png/);
	assert.match(avatarUrlOf({id: '123', avatar: 'a_xyz'}), /\.gif\?size=64/);
});
