// SPDX-License-Identifier: AGPL-3.0-or-later
// io build31 NG詳細 担当B (2026-12-22):
// (1) Discord一度接続できたが2度目からAPI401
// (2) Discordモード左側サイズ可変できない
// (3) チャットUI色がFluxerと違う
// (4) Discord装飾文字等が正しく表示されない
// Root causes pinned here:
// (1) Token was only trim()ed: a pasted "Bot <token>", surrounding quotes
//     or internal whitespace/newlines survived save+load+proxy and were
//     sent as `Bot Bot …` / `Bot "…"` -> 401. Worse, every keystroke
//     saved immediately, so editing the field overwrote a valid saved
//     token with a partial value; the live session kept working and the
//     NEXT open auto-connected with the corrupted saved value -> 401.
//     Connect also used component state instead of re-reading the saved
//     token (empty/stale state on reopen).
// (2) Left column width was the fixed --layout-sidebar-width with no
//     drag handle and no persistence.
// (3) Surfaces used Discord tokens/fallbacks (background-primary root,
//     background-tertiary rail/user-panel, --background-floating which
//     does not exist in Fluxer so the #111214 fallback rendered, Discord
//     blurple rgba(88,101,242) mentions/reactions, #5865f2/#00a8fc
//     fallbacks) instead of Fluxer本体 tokens (background-secondary
//     shell, background-secondary-lighter header/members, background-
//     textarea composer, text-chat, markup-mention-fill, code-inline-bg,
//     form-surface-background floating surfaces).
// (4) Markdown parser gaps: ***bold-italic***, \escapes, <t:…:R>
//     timestamps, @everyone/@here, </command:id>, -# subtext, >>> quote,
//     ordered/nested lists, ``double-backtick code``, <url> suppressed
//     links, masked-link titles, URL trailing punctuation, and
//     intraword_underscore wrongly italicized.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {
	clampDiscordSidebarWidth,
	discordTokenDiagnostics,
	formatDiscordTimestamp,
	isDiscordTokenShapeValid,
	normalizeDiscordToken,
	parseDiscordMarkdown,
} from './discordUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const readHere = (p) => readFileSync(join(here, p), 'utf8');
const root = join(here, '..', '..', '..', '..', '..');
const readRoot = (p) => readFileSync(join(root, p), 'utf8');

// Synthetic shape-valid value, generated so no token-like literal is stored.
const VALID = `${'A'.repeat(24)}.${'B'.repeat(6)}.${'C'.repeat(30)}`;

test('(1) token normalization strips Bot/Bearer prefix, quotes and whitespace', () => {
	assert.equal(normalizeDiscordToken(VALID), VALID);
	assert.equal(normalizeDiscordToken(`Bot ${VALID}`), VALID);
	assert.equal(normalizeDiscordToken(`bot ${VALID}`), VALID);
	assert.equal(normalizeDiscordToken(`Bearer ${VALID}`), VALID);
	assert.equal(normalizeDiscordToken(`"${VALID}"`), VALID);
	assert.equal(normalizeDiscordToken(`'${VALID}'`), VALID);
	assert.equal(normalizeDiscordToken(`  ${VALID}\n`), VALID);
	assert.equal(normalizeDiscordToken(`${VALID.slice(0, 20)}\n${VALID.slice(20)}`), VALID);
	assert.equal(normalizeDiscordToken(`"Bot ${VALID}"`), VALID);
	assert.equal(normalizeDiscordToken(''), '');
	assert.equal(normalizeDiscordToken(null), '');
	assert.equal(normalizeDiscordToken(undefined), '');
});

test('(1) token diagnostics report length/prefix only, never the value', () => {
	const diag = discordTokenDiagnostics(`Bot "${VALID}"`);
	assert.equal(diag.length, VALID.length);
	assert.equal(diag.hadPrefix, true);
	assert.equal(diag.hadQuotes, true);
	assert.equal(diag.shapeValid, true);
	assert.ok(!JSON.stringify(diag).includes(VALID.slice(0, 12)));
	assert.equal(isDiscordTokenShapeValid(VALID), true);
	assert.equal(isDiscordTokenShapeValid(VALID.slice(0, 20)), false);
	assert.equal(isDiscordTokenShapeValid(''), false);
});

test('(1) saved token cannot be overwritten by a partial edit; load self-heals', () => {
	const settings = readHere('studioSettings.ts');
	// Save normalizes and refuses to clobber a shape-valid saved token
	// with a malformed (partially edited) value unless forced after a
	// proven-successful connect.
	assert.match(settings, /normalizeDiscordToken/);
	assert.match(settings, /isDiscordTokenShapeValid/);
	assert.match(settings, /force/);
	// Load returns the normalized value (and rewrites a corrupted saved
	// value), so reopening never sends Bot-prefixed/quoted garbage.
	assert.match(settings, /loadDiscordSettings[\s\S]*normalizeDiscordToken/);
});

test('(1) connect re-reads the saved token and logs length/prefix only', () => {
	const mode = readHere('DiscordMode.tsx');
	assert.match(mode, /const connect = useCallback\(async \(\) => \{[\s\S]*?loadSavedToken\(\)/);
	assert.match(mode, /recordDebugAction\([^)]*長さ/);
	assert.doesNotMatch(mode, /recordDebugAction\([^)]*\$\{token\}/);
	// Successful connect force-saves the proven token.
	assert.match(mode, /saveDiscordToken\(effectiveToken, \{force: true\}\)/);
});

test('(1) api + main proxy normalize and never send an empty Bot header', () => {
	const api = readHere('discordApi.ts');
	assert.match(api, /normalizeDiscordToken\(token\)/);
	assert.match(api, /未入力/);
	const proxy = readRoot('fluxer_desktop/src/main/DiscordApiProxy.ts');
	assert.match(proxy, /normalizeDiscordToken/);
	assert.doesNotMatch(proxy, /Bot \$\{String\(req\.token/);
	// PUT bodies (ban delete_message_seconds) must reach Discord too.
	assert.match(proxy, /method === 'PUT'/);
});

test('(2) left column is drag-resizable, clamped and persisted', () => {
	assert.equal(clampDiscordSidebarWidth(320), 320);
	assert.equal(clampDiscordSidebarWidth(10), 160);
	assert.equal(clampDiscordSidebarWidth(9999), 480);
	assert.equal(clampDiscordSidebarWidth(Number.NaN), 320);
	const mode = readHere('DiscordMode.tsx');
	assert.match(mode, /discord\.mode\.sidebar-resize/);
	assert.match(mode, /cursor: 'col-resize'/);
	assert.match(mode, /onPointerDown/);
	assert.match(mode, /role="separator"/);
	assert.doesNotMatch(mode, /width: 'var\(--layout-sidebar-width\)'/);
	const settings = readHere('studioSettings.ts');
	assert.match(settings, /sidebarWidth/);
	assert.match(settings, /saveDiscordSidebarWidth/);
});

test('(3) chat colors are Fluxer本体 tokens, no Discord fallbacks', () => {
	const mode = readHere('DiscordMode.tsx');
	// Fluxer shell: guild rail + sidebar + content = background-secondary;
	// header/member column = background-secondary-lighter; composer =
	// background-textarea; message text = text-chat.
	assert.match(mode, /background: 'var\(--background-secondary\)', color: 'var\(--text-primary\)'/);
	assert.match(mode, /data-flx="discord\.mode\.rail"[\s\S]{0,0}/);
	assert.match(mode, /--background-secondary-lighter/);
	assert.match(mode, /--background-textarea/);
	assert.match(mode, /--text-chat\)/);
	assert.match(mode, /--markup-mention-fill/);
	assert.match(mode, /--code-inline-bg/);
	assert.match(mode, /--code-block-bg/);
	assert.match(mode, /--form-surface-background/);
	// Discord-only tokens/hex that made it look like Discord, not Fluxer.
	assert.doesNotMatch(mode, /--background-floating/);
	assert.doesNotMatch(mode, /#5865f2|#00a8fc|#1e1f22|#2b2d31|#121214|#111214|#232428|#da373c/);
	assert.doesNotMatch(mode, /rgba\(88,101,242/);
	// background-primary only inside Fluxer's reaction color-mix, never
	// as a surface background.
	assert.doesNotMatch(mode, /background: 'var\(--background-primary/);
	assert.doesNotMatch(mode, /var\(--background-tertiary/);
});

const lookup = {
	users: new Map([['111', 'io']]),
	channels: new Map([['222', 'general']]),
	roles: new Map([['333', 'Admin']]),
};
const firstChildren = (content) => parseDiscordMarkdown(content, lookup)[0].children;

test('(4) bold-italic, escapes and intraword underscores', () => {
	assert.deepEqual(firstChildren('***太斜***'), [
		{type: 'bold', children: [{type: 'italic', children: [{type: 'text', text: '太斜'}]}]},
	]);
	assert.deepEqual(firstChildren('\\*そのまま\\*'), [{type: 'text', text: '*そのまま*'}]);
	assert.deepEqual(firstChildren('snake_case_name'), [{type: 'text', text: 'snake_case_name'}]);
	assert.deepEqual(firstChildren('_斜体_'), [{type: 'italic', children: [{type: 'text', text: '斜体'}]}]);
	assert.deepEqual(firstChildren('a **b _c_ d** e'), [
		{type: 'text', text: 'a '},
		{
			type: 'bold',
			children: [
				{type: 'text', text: 'b '},
				{type: 'italic', children: [{type: 'text', text: 'c'}]},
				{type: 'text', text: ' d'},
			],
		},
		{type: 'text', text: ' e'},
	]);
});

test('(4) timestamps, everyone/here and slash-command mentions', () => {
	assert.deepEqual(firstChildren('<t:1700000000:R>'), [{type: 'timestamp', unix: 1700000000, style: 'R'}]);
	assert.deepEqual(firstChildren('<t:1700000000>'), [{type: 'timestamp', unix: 1700000000, style: 'f'}]);
	assert.deepEqual(firstChildren('@everyone @here'), [
		{type: 'mention', kind: 'everyone', label: '@everyone'},
		{type: 'text', text: ' '},
		{type: 'mention', kind: 'everyone', label: '@here'},
	]);
	assert.deepEqual(firstChildren('</ping:123456>'), [{type: 'mention', kind: 'command', label: '/ping'}]);
	const now = 1700000000 * 1000;
	assert.match(formatDiscordTimestamp(1700000000 - 3600, 'R', now), /1時間前/);
	assert.match(formatDiscordTimestamp(1700000000 + 86400, 'R', now), /1日後/);
	assert.match(formatDiscordTimestamp(1700000000, 'd', now), /2023/);
});

test('(4) subtext, multi-line quote, ordered and nested lists', () => {
	assert.deepEqual(parseDiscordMarkdown('-# 小さい文字', lookup), [
		{type: 'subtext', children: [{type: 'text', text: '小さい文字'}]},
	]);
	const quoted = parseDiscordMarkdown('>>> 一行目\n二行目', lookup);
	assert.equal(quoted.length, 1);
	assert.equal(quoted[0].type, 'quote');
	assert.deepEqual(parseDiscordMarkdown('1. 一つ目\n2. 二つ目', lookup), [
		{type: 'orderedListItem', index: 1, depth: 0, children: [{type: 'text', text: '一つ目'}]},
		{type: 'orderedListItem', index: 2, depth: 0, children: [{type: 'text', text: '二つ目'}]},
	]);
	const nested = parseDiscordMarkdown('- 親\n  - 子', lookup);
	assert.equal(nested[0].depth, 0);
	assert.equal(nested[1].depth, 1);
});

test('(4) double-backtick code, suppressed/masked links, URL punctuation', () => {
	assert.deepEqual(firstChildren('``a `b` c``'), [{type: 'code', text: 'a `b` c'}]);
	assert.deepEqual(firstChildren('<https://example.com/a>'), [
		{type: 'link', label: 'https://example.com/a', url: 'https://example.com/a'},
	]);
	const masked = firstChildren('[表示](https://example.com "題")');
	assert.equal(masked[0].type, 'link'); assert.equal(masked[0].url, 'https://example.com');
	assert.deepEqual(firstChildren('見て https://example.com/a。次'), [
		{type: 'text', text: '見て '},
		{type: 'link', label: 'https://example.com/a', url: 'https://example.com/a'},
		{type: 'text', text: '。次'},
	]);
});

test('(4) existing notation still parses (no regression)', () => {
	assert.deepEqual(firstChildren('**太字** と <@111> と <#222> と <@&333>'), [
		{type: 'bold', children: [{type: 'text', text: '太字'}]},
		{type: 'text', text: ' と '},
		{type: 'mention', kind: 'user', label: '@io', id: '111'},
		{type: 'text', text: ' と '},
		{type: 'mention', kind: 'channel', label: '#general', id: '222'},
		{type: 'text', text: ' と '},
		{type: 'mention', kind: 'role', label: '@Admin', id: '333'},
	]);
	assert.equal(parseDiscordMarkdown('# 見出し', lookup)[0].type, 'heading');
	assert.equal(parseDiscordMarkdown('> 引用', lookup)[0].type, 'quote');
	assert.equal(parseDiscordMarkdown('```js\ncode\n```', lookup)[0].type, 'codeBlock');
});
