// add40: DiscordフォーラムUI（ヘッダー/トピック・検索・タグ絞り込み・
// 並び替え・リスト/ギャラリー・投稿カード）とチャンネルリンクの
// マウスオーバー（背景+下線+titleツールチップ）。
// 旧フォーラムは単純なスレッド一覧で、channelId未設定のため
// channel?.available_tags 参照はタグ名が解決できなかった。
// none（─未選択）/未接続警告なしOKと既存修正は回帰させない。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, p), 'utf8');
const mode = read('DiscordMode.tsx');
const panel = read('StudioPanel.tsx');
const engine = read('engine.ts');
const forum = mode.slice(mode.indexOf('const ForumView'), mode.indexOf('export const DiscordMode'));

test('フォーラム: ヘッダー/トピック/件数（アーカイブ含む）', () => {
	for (const t of [
		'discord.mode.threads.header',
		'discord.mode.threads.topic',
		'アーカイブ済み ${archivedCount}件',
		'availableTags: c.available_tags ?? []',
		'topic: c.topic ?? null',
	]) assert.ok(mode.includes(t), t);
	// 旧: channelId未設定のフォーラムで channel?.available_tags を引いていた
	assert.ok(!mode.includes('channel?.available_tags'), 'stale channel tag lookup removed');
});

test('フォーラム: 検索（タイトル/投稿者/タグ名）・タグ絞り込みチップ', () => {
	for (const t of [
		'discord.mode.threads.search',
		'フォーラム内を検索',
		'discord.mode.threads.tag-filters',
		'discord.mode.threads.tag-filter-all',
		'aria-pressed={selectedTagIds.includes(tag.id)}',
		'selectedTagIds.every((id) => (t.applied_tags ?? []).includes(id))',
		'tagCounts.get(tag.id)',
		'discord.mode.threads.clear-filters',
	]) assert.ok(forum.includes(t), t);
});

test('フォーラム: 並び替え（アクティビティ/作成/返信）と表示切替', () => {
	for (const t of [
		'<option value="activity">最近のアクティビティ</option>',
		'<option value="created">作成日時</option>',
		'<option value="replies">返信数</option>',
		'threadActivityAt(b) - threadActivityAt(a)',
		'threadCreatedAt(b) - threadCreatedAt(a)',
		'discord.mode.threads.layout-list',
		'discord.mode.threads.layout-gallery',
		"repeat(auto-fill, minmax(240px, 1fr))",
		// Discord既定値（default_sort_order/default_forum_layout）を初期値に使う
		"defaultSortOrder === 1 ? 'created' : 'activity'",
		"defaultForumLayout === 2 ? 'gallery' : 'list'",
	]) assert.ok(forum.includes(t), t);
});

test('フォーラム: カード（投稿者・作成/アーカイブ時刻・返信/参加・タグ・バッジ・ホバー）', () => {
	for (const t of [
		'avatarUrlOf(owner.user)',
		'displayNameOf(owner)',
		'投稿者不明',
		'threadCreatedAt(t)',
		'archive_timestamp',
		'💬 返信 {replies}件',
		'👥 参加 {t.member_count}人',
		'discord.mode.threads.thread.tags',
		'discord.mode.threads.thread.archived-badge',
		'📦 アーカイブ済み',
		'onMouseEnter={() => setHoverId(t.id)}',
		"hovered\n\t\t\t\t\t\t\t\t\t\t? 'var(--background-modifier-hover)'",
		'data-flx="discord.mode.threads.thread"',
	]) assert.ok(forum.includes(t), t);
	// 作成時刻は create_timestamp、無ければスレッドID（snowflake）から
	assert.ok(mode.includes('1420070400000') && mode.includes('create_timestamp'));
	// 返信数は総メッセージ数-1（起点投稿を除く）、不明なら出さない
	assert.ok(mode.includes('Math.max(0, total - 1)'));
});

test('フォーラム: 空状態（投稿なし/絞り込み不一致を区別）', () => {
	for (const t of [
		'discord.mode.threads.empty',
		'まだ投稿がありません',
		'条件に合う投稿がありません',
		'絞り込みを解除',
	]) assert.ok(forum.includes(t), t);
});

test('リンク マウスオーバー: チャンネルメンション/チャンネルURL/外部リンク', () => {
	// 共通ホバー部品: 背景変化+下線、フォーカスでも同じ
	for (const t of [
		'const HoverAnchor',
		'const HoverMentionButton',
		"background: hovered ? 'var(--background-modifier-hover)'",
		"background: hovered ? 'var(--background-modifier-selected)' : 'var(--markup-mention-fill)'",
		"textDecoration: hovered ? 'underline' : 'none'",
		'onMouseEnter={() => setHovered(true)}',
		'onFocus={() => setHovered(true)}',
	]) assert.ok(mode.includes(t), t);
	// titleツールチップ: 遷移先が分かる文言/URL
	for (const t of [
		'title={`${node.label} チャンネルを開く`}',
		'title={`チャンネルを開く: ${node.url}`}',
		'dataFlx="discord.mode.chat.channel-url-link"',
		'dataFlx="discord.mode.chat.external-link"',
		'title={node.url}',
		// 埋め込みタイトル・添付ファイルの外部リンクも同じホバー
		'dataFlx="discord.mode.chat.embed-link"',
		'dataFlx="discord.mode.chat.attachment-file"',
	]) assert.ok(mode.includes(t), t);
	// 遷移そのものは不変（内部遷移はpreventDefault、外部は新規タブ）
	assert.ok(mode.includes('onChannelLink(channelLink.channelId, channelLink.guildId)'));
	assert.ok(mode.includes('e.preventDefault()'));
});

test('回帰禁止: none（─未選択）/未接続警告なしOK', () => {
	assert.doesNotMatch(panel, /input-unconnected/);
	assert.doesNotMatch(panel, /入力未接続/);
	const state = engine.slice(engine.indexOf('inputSourceState(trackId'));
	assert.match(state.slice(0, 1400), /source === '─' \? null/);
});

test('回帰禁止: フォーラム取得（アクティブ+アーカイブ）と既存導線', () => {
	for (const t of [
		'discordThreadListPaths(guildId, c.id)',
		'mergeDiscordThreads(activeThreads, archivedThreads, c.id)',
		'onOpen={(t) => void openChannel(t)}',
		'key={view.forumId}',
		'saveDiscordToken(effectiveToken, {force: true})',
	]) assert.ok(mode.includes(t), t);
});
