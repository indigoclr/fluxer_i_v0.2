// build34 io実機NG全部修正: 標準OK回帰禁止・一般表記 / Discord二重・
// ブツブツ・未対応形式・接続ユーザー・接続画面・インチャット・スレッド・
// ウェルカム・プロフィール・引用太字リストマスクリンク山括弧URL /
// VST認可 / Fluxerマスター小さい二重 / PTT文字不要・ミキサーアイコン・
// アプリ選択インサート最下部 / Discordプロフィール横PTT。
// 原因は実コード実測（対応表build34節）。憶測断定なし。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {parseDiscordMarkdown} from './discordUiCore.mjs';
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(here, p), 'utf8');
const mode = read('DiscordMode.tsx');
const panel = read('StudioPanel.tsx');
const engine = read('engine.ts');
const dv = read('discordVoice.ts');
const main = readFileSync(join(root, 'fluxer_desktop/src/main/DiscordVoice.ts'), 'utf8');
const ua = readFileSync(join(here, '..', '..', 'app/components/layout/UserArea.tsx'), 'utf8');

test('markdown: 引用内リスト/太字・マスクリンク山括弧・太字内リンク', () => {
	const q = parseDiscordMarkdown('> - **太字** [表示](<https://example.com>)');
	assert.equal(q[0].type, 'quote');
	assert.equal(q[0].blocks[0].type, 'listItem');
	assert.equal(q[0].blocks[0].children[0].type, 'bold');
	const link = q[0].blocks[0].children.find((n) => n.type === 'link');
	assert.equal(link.url, 'https://example.com');
	const b = parseDiscordMarkdown('**[表示](https://e.com)**')[0].children[0];
	assert.equal(b.type, 'bold'); assert.equal(b.children[0].type, 'link');
	const a = parseDiscordMarkdown('<https://example.com/path_(x)>')[0].children[0];
	assert.equal(a.url, 'https://example.com/path_(x)');
});
test('Discord未対応形式・ウェルカム・プロフィール表示', () => {
	for (const t of ['systemMessageText','ようこそ','renderComponents','message_snapshots','m.poll','attachment-video','attachment-audio','discord.mode.profile','未対応のメッセージ形式','interaction_metadata']) assert.ok(mode.includes(t), t);
});
test('接続ユーザー・インチャット・接続画面・スレッド・PTT横', () => {
	for (const t of ['voice-member','openVoiceChat','voice-chat','voice-connected-band','threads/active','discord.mode.user-panel.ptt','toggleTransmitMode']) assert.ok(mode.includes(t), t);
	assert.ok(main.includes('GUILD_CREATE') && main.includes('connectGateway'));
	assert.ok(!main.includes('m.channelId === this.channelId'), '全チャンネル occupants 公開');
});
test('二重経路ガード: single-flight・fixed二重捕捉・resyncキャンセル', () => {
	assert.ok(dv.includes('startAudioEndsPromise') && dv.includes('scheduledSources'));
	assert.ok(engine.includes("trackId === 'fixed-mono' && getLiveStudioMixer()?.mode === 'publish'"));
	assert.ok(engine.includes('attaching'));
	assert.ok(main.includes('Keep ssrc->user'), '移動時保持');
});
test('一般表記・内部ID不変・PTT文字なし・ミキサーアイコン', () => {
	assert.ok(panel.includes("BUILTIN_DISPLAY") && panel.includes("iEQ:'EQ'"));
	// build35: plugin parameter/title names are English.
	assert.ok(panel.includes("? 'EQ'") && panel.includes("? 'Compressor'"));
	assert.ok(panel.includes('kHz') && panel.includes('dB'));
	assert.ok(!/^\s*PTT\s*$/m.test(ua) && !/^\s*ミキサー\s*$/m.test(ua));
	assert.ok(ua.includes('aria-label="ミキサー"'));
});
test('VST認可導線: エディタ常時・状態なし再試行', () => {
	assert.ok(panel.includes("status?.status === 'running' && status.instanceId !== null"));
	assert.ok(engine.includes('clearState'));
});
test('トークン保存接続OK回帰: 経路不変', () => {
	assert.ok(mode.includes('saveDiscordToken(effectiveToken, {force: true})'));
	assert.ok(mode.includes('loadSavedToken()'));
});
test('再起動保持OK回帰: 保存経路不変', () => {
	assert.ok(engine.includes('updateStudioProfile') || read('studioSettings.ts').includes('getProtectedLocalStorage'));
	assert.ok(mode.includes('saveDiscordToken(effectiveToken, {force: true})'));
});
test('ホスト側接続エラー: 段明記+自動再接続1回', () => {
	assert.ok(engine.includes('ホスト接続エラー') && engine.includes('autoRetried'));
});
test('音声共有中画面右クリック: 共有出力変更項目', () => {
	const menu = readFileSync(join(root,'fluxer_app/src/features/voice/components/ActiveScreenShareMenu.tsx'),'utf8');
	assert.ok(menu.includes('共有出力を変更') && menu.includes("initialTab: 'audio'"));
});
test('内蔵プラグインノブ式・ポップアップ画面外押下のみ閉じる (build35で縦フェーダーから変更)', () => {
	assert.ok(!panel.includes("writingMode: 'vertical-lr'"));
	assert.ok(panel.includes('Rotary knob (io build35'));
	assert.ok(!panel.includes('プラグイン編集を閉じる'));
	assert.ok(panel.includes('Close only by pressing outside'));
});
