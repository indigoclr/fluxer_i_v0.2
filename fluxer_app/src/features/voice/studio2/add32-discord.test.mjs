// io build32 NG (担当B Discord): ミキサーボタンをアイコン置換 / 再接続・切断は
// 右上ステータス表記を削除しそこへ配置 / フォーラム・期限切れスレッドへ
// アクセス不可 / チャット内別チャンネルリンクが踏めない / 2度目起動で
// トークン保存されていない / 時間経過で表面ログインできるがトークン未入力
// 扱い・履歴読込不可・チャンネル遷移不可。
// 原因: (1) フォーラムは threads/active のみ取得で archived(期限切れ)が
//   構造上出ず、スレッド種別11/12も一覧対象外だった。
// (2) <#id> 解析ノードが id を捨てラベルのみ保持し、描画も素の span。
//   discord.com/channels/... URL も外部リンク扱いで遷移しなかった。
// (3) トークンは巨大プロファイルJSON内にのみ保存され、connect 時の
//   force保存の成否を無視して失敗フラグを消していたため、保存失敗でも
//   「接続済み」になり次回起動で消えた。設定変更通知は tokenRef を保存値
//   (空)で無条件上書きし、表面ログインのまま未入力化した。入力欄は
//   guilds>0 で非表示のため再入力もできず、ポーリング失敗は無言だった。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const mode = readFileSync(join(here, 'DiscordMode.tsx'), 'utf8');
const settings = readFileSync(join(here, 'studioSettings.ts'), 'utf8');
const proxy = readFileSync(
	join(here, '..', '..', '..', '..', '..', 'fluxer_desktop', 'src', 'main', 'DiscordApiProxy.ts'),
	'utf8',
);

test('(1) ミキサーボタンは文字でなくミキサーアイコン(SVGフェーダー)', () => {
	const at = mode.indexOf('discord.mode.user-panel.mixer');
	assert.ok(at >= 0);
	const around = mode.slice(at - 400, at + 900);
	assert.match(around, /<svg/, 'SVGアイコンを描画');
	assert.match(around, /aria-label="ミキサー"/, 'aria-labelは維持');
	assert.doesNotMatch(mode.slice(at, at + 400), />\s*ミキサー\s*</, '文字ラベルは残さない');
});

test('(2) 再接続・切断は右上ステータス表記を削除した場所(ヘッダ右端)に配置', () => {
	assert.doesNotMatch(mode, /discord\.mode\.user-panel\.reconnect/, 'プロフィール横から除去');
	assert.doesNotMatch(mode, /discord\.mode\.user-panel\.disconnect/, 'プロフィール横から除去');
	const headerAt = mode.indexOf('discord.mode.header.actions');
	assert.ok(headerAt >= 0, 'ヘッダ右端アクション');
	const header = mode.slice(headerAt, headerAt + 1600);
	assert.match(header, /再接続/);
	assert.match(header, /切断/);
	// 右上ステータス表記 {status} はヘッダから削除されている
	const headerBlock = mode.slice(mode.indexOf('<main'), mode.indexOf('discord.mode.token-entry'));
	assert.doesNotMatch(headerBlock, /\{status\}/, 'ステータス表記は削除');
});

test('(3) フォーラムは active + archived(期限切れ) 両方を取得し統合する', async () => {
	const {discordThreadListPaths, mergeDiscordThreads} = await import('./discordUiCore.mjs');
	assert.deepEqual(discordThreadListPaths('g1', 'f1'), [
		'/guilds/g1/threads/active',
		'/channels/f1/threads/archived/public?limit=100',
	]);
	const active = [
		{id: 't2', name: '現行', parent_id: 'f1', last_message_id: '200'},
		{id: 'tx', name: '別フォーラム', parent_id: 'f9', last_message_id: '999'},
	];
	const archived = [
		{id: 't1', name: '期限切れ', parent_id: 'f1', last_message_id: '100', thread_metadata: {archived: true}},
		{id: 't2', name: '現行(旧)', parent_id: 'f1', last_message_id: '150'},
	];
	const merged = mergeDiscordThreads(active, archived, 'f1');
	assert.deepEqual(
		merged.map((t) => t.id),
		['t2', 't1'],
		'親で絞り、重複はactive優先、期限切れも残る',
	);
	assert.equal(merged[1].thread_metadata.archived, true);
	assert.match(mode, /discordThreadListPaths\(guildId, c\.id\)/, 'フォーラム取得に使用');
	assert.match(mode, /mergeDiscordThreads\(/, '統合して表示');
	assert.match(mode, /PUBLIC_THREAD: 11/, 'スレッド種別を一覧対象に');
	assert.match(mode, /アーカイブ済み/, '期限切れ表示');
});

test('(4) チャット内チャンネルリンク(<#id>とchannels URL)が踏めて遷移する', async () => {
	const {parseDiscordMarkdown, parseDiscordChannelLink} = await import('./discordUiCore.mjs');
	const lookup = {users: new Map(), channels: new Map([['123', '別チャンネル']]), roles: new Map()};
	const blocks = parseDiscordMarkdown('ここ <#123> を見て', lookup);
	const mention = blocks[0].children.find((n) => n.type === 'mention');
	assert.equal(mention.kind, 'channel');
	assert.equal(mention.id, '123', '遷移先idを保持する');
	assert.equal(mention.label, '#別チャンネル');
	assert.deepEqual(parseDiscordChannelLink('https://discord.com/channels/111/222/333'), {
		guildId: '111',
		channelId: '222',
		messageId: '333',
	});
	assert.deepEqual(parseDiscordChannelLink('https://discord.com/channels/@me/222'), {
		guildId: null,
		channelId: '222',
		messageId: null,
	});
	assert.equal(parseDiscordChannelLink('https://example.com/channels/1/2'), null);
	assert.match(mode, /onChannelLink/, '描画から遷移ハンドラへ配線');
	assert.match(mode, /openChannelById/, '一覧外チャンネルも取得して開く');
	assert.match(mode, /parseDiscordChannelLink\(node\.url\)/, 'channels URLは内部遷移');
});

test('(5) トークンは専用キーへ保存し読み戻し検証、削除は墓標で復活しない', () => {
	assert.match(settings, /DISCORD_TOKEN_STORAGE_KEY = 'studio2-discord-token-v1'/);
	assert.match(settings, /getProtectedLocalStorage\(\)\?\.getItem\(DISCORD_TOKEN_STORAGE_KEY\)/, '専用キーを読む');
	assert.match(settings, /storage\.setItem\(DISCORD_TOKEN_STORAGE_KEY, normalized\)/, '専用キーへ書く');
	// 出荷ビルドは window.localStorage を削除する(ProtectedWebStorage)。
	// 直接触ると保存が無言で失敗し2度目起動でトークンが消える(根本原因)。
	assert.doesNotMatch(settings, /window\.localStorage\.(getItem|setItem|removeItem)/);
	assert.match(settings, /from '@app\/features\/platform\/state\/ProtectedWebStorage'/);
	assert.match(settings, /readBack !== normalized/, '読み戻し検証で保存成否を判定');
	assert.match(settings, /discordTokenDeleted/, '明示削除だけを通知で区別');
});

test('(6) connectは保存成否を握り潰さず、通知で入力済みトークンを空で上書きしない', () => {
	assert.match(mode, /tokenSaveFailedRef\.current = !saveDiscordToken\(effectiveToken, \{force: true\}\)/);
	assert.doesNotMatch(mode, /saveDiscordToken\(effectiveToken, \{force: true\}\);\s*\n\s*tokenSaveFailedRef\.current = false;/);
	assert.match(mode, /if \(!next && normalizeDiscordToken\(tokenRef\.current\) && !detail\?\.discordTokenDeleted\)/);
});

test('(7) 表面ログインでもトークン無しなら入力欄を出し、認証失敗は表面化する', async () => {
	const {shouldShowDiscordTokenEntry, isDiscordAuthFailure} = await import('./discordUiCore.mjs');
	assert.equal(shouldShowDiscordTokenEntry(0, 'tok'), true);
	assert.equal(shouldShowDiscordTokenEntry(3, ''), true, 'guilds表示中でも未入力なら入力欄');
	assert.equal(shouldShowDiscordTokenEntry(3, 'tok'), false);
	assert.equal(shouldShowDiscordTokenEntry(3, 'tok', true), true, '401時はトークンがあっても再入力欄');
	assert.equal(isDiscordAuthFailure(new Error('Discord API 401: Unauthorized（トークン無効）')), true);
	assert.equal(isDiscordAuthFailure(new Error('Discord API: ボットトークンが未入力です')), true);
	assert.equal(isDiscordAuthFailure(new Error('Discord API 403: Missing Access')), false);
	assert.match(mode, /shouldShowDiscordTokenEntry\(guilds\.length, currentToken\(\), tokenAuthFailed\)/);
	assert.match(mode, /isDiscordAuthFailure\(e\)/, 'ポーリング/再検証で認証失敗を表面化');
});

test('(8) プロキシはBot User-Agentを送り、未入力を401と偽らない', () => {
	assert.match(proxy, /'User-Agent': 'DiscordBot \(/);
	assert.match(proxy, /status: 400, body: \{message: 'ボットトークンが未入力です'\}/);
});

test('(9) Discord内ミキサーは覆うオーバーレイでなくFluxer同じ分割可変(下端追随)', () => {
	// StudioMixerOverlay は app-container を縮めるが Discord 画面は
	// body ポータル固定 bottom:0 のため縮まず、ミキサーが覆っていた。
	// Discord 画面の下端をミキサー高さへ追随させ、ドラッグ/保存比率/
	// 閉じるに同じ境界で分割する。
	assert.match(mode, /voice\.studio2\.mixer-overlay/, 'ミキサー要素を観測');
	assert.match(mode, /ResizeObserver/, 'ドラッグ中の高さ変化に追随');
	assert.match(mode, /bottom: mixerHeight/, 'Discord画面の下端=ミキサー高さ');
	assert.match(mode, /observer\?\.disconnect\(\)/, '後始末');
});
