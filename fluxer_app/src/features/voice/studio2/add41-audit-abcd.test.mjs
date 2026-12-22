// 16差し戻し add41 A-D 有限クリア条件:
// A 背景自身へのpointerdownだけ閉じ、内側押下→外側解放では開いたまま、
//   外側押下では閉じる実ポインタ列。
// B controlsContainer内へ移し上段横長ミキサーボタンを残さない。
// C direct/send/Bus各寄与・send level/tap・合算実効をログへ出し、
//   既知信号で表示値と送信PCM dBが一致。
// D 永続行動ログから最新エラーと件数を導出し再起動後fixtureで一致、
//   ResizeObserver反復は集約し未捕捉エラーとして反復記録しない。
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
	isResizeObserverLoopMessage,
	pluginPopupStaysOpenAfter,
	shouldClosePluginPopupOnPointerDown,
	summarizeDebugErrors,
} from './add41Core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(here, p), 'utf8');
const panel = read('StudioPanel.tsx');
const engine = read('engine.ts');
const debugSection = read('DebugLogSection.tsx');
const debugLogger = read('debugLogger.ts');
const ua = readFileSync(join(here, '..', '..', 'app/components/layout/UserArea.tsx'), 'utf8');

// Extract the exact pure blocks the graph runs ([send-pure]+[tx-gain-pure]).
const sendPure = engine.match(/\/\/ \[send-pure:start\][\s\S]*?\/\/ \[send-pure:end\]/)?.[0];
const txPure = engine.match(/\/\/ \[tx-gain-pure:start\][\s\S]*?\/\/ \[tx-gain-pure:end\]/)?.[0];
assert.ok(sendPure && txPure, 'pure blocks present');
const purePath = join(mkdtempSync(join(tmpdir(), 'studio2-add41-')), 'tx-pure.mts');
writeFileSync(purePath, `${sendPure}\n${txPure}\n`);
const E = await import(pathToFileURL(purePath).href);

const track = (kind, patch = {}) => ({
	id: kind, kind, faderDb: 0, pan: 0, panLeft: -50, panRight: 50,
	muted: false, soloed: false, soloSafe: false, off: false, monitor: false,
	outputDest: kind === 'master' ? 'Master OUT' : 'Master',
	sends: E.emptySends(), ...patch,
});
const configs = (fixedPatch = {}, busPatch = {}, masterPatch = {}) => [
	track('fixed-mono', fixedPatch), track('extra-stereo'),
	track('bus', busPatch), track('master', masterPatch),
];
const send = (patch = {}) => ({dest: 'bus', levelDb: 0, pan: 0, preFader: false, muted: false, ...patch});
const withSends = (...slots) => {
	const sends = E.emptySends();
	slots.forEach((slot, i) => { sends[i] = slot; });
	return {sends};
};

test('A: 実ポインタ列 — 内側押下→外側解放は開いたまま、外側押下は閉じる', () => {
	assert.equal(shouldClosePluginPopupOnPointerDown(true), true);
	assert.equal(shouldClosePluginPopupOnPointerDown(false), false);
	// Drag a knob inside, release outside: pointerdown inside,
	// pointerup+click land on backdrop (common ancestor). Stays open.
	assert.equal(pluginPopupStaysOpenAfter([
		{type: 'pointerdown', target: 'inside'},
		{type: 'pointermove', target: 'backdrop'},
		{type: 'pointerup', target: 'backdrop'},
		{type: 'click', target: 'backdrop'},
	]), true);
	// Press on backdrop itself closes immediately.
	assert.equal(pluginPopupStaysOpenAfter([
		{type: 'pointerdown', target: 'backdrop'},
		{type: 'pointerup', target: 'backdrop'},
		{type: 'click', target: 'backdrop'},
	]), false);
	// Wiring: backdrop pointerdown target identity, no click-close left.
	assert.match(panel, /onPointerDown=\{\(e\) => \{ if \(shouldClosePluginPopupOnPointerDown\(e\.target === e\.currentTarget\)\) onClose\(\); \}\}/);
	const popup = panel.slice(panel.indexOf('voice.studio2.plugin-popup"'));
	assert.doesNotMatch(popup.slice(0, 900), /onClick=\{onClose\}/, '背景click閉じ撤去');
});

test('B: ミキサーはプロフィール横controlsContainer内、上段横長なし', () => {
	const controlsAt = ua.indexOf('controlsContainer');
	const mixerAt = ua.indexOf('studio-mixer-button');
	const rowAt = ua.indexOf('discord-mode-row');
	const profileAt = ua.indexOf('userAreaContainer');
	assert.ok(mixerAt > controlsAt && controlsAt > profileAt, 'controlsContainer内');
	assert.ok(!(mixerAt > rowAt && mixerAt < profileAt), '上段入口行に残さない');
	assert.equal(ua.split('studio-mixer-button').length - 1, 1, 'デスクトップ入口は1つ');
	const around = ua.slice(mixerAt - 700, mixerAt + 200);
	assert.match(around, /styles\.controlButton/, 'プロフィール横アイコン欄のボタン様式');
	assert.match(around, /aria-label="ミキサー"/);
	assert.doesNotMatch(ua.slice(rowAt, profileAt), /ミキサー/, '上段行はDiscordのみ');
});

test('C: 寄与内訳 — direct/sendA-E/Bus/tap/level/合算を名指し', () => {
	const b = E.micTxGainBreakdown(configs(withSends(send({levelDb: -6}), send({preFader: true, levelDb: 3}))), 100);
	assert.equal(b.contributions.length, 6, 'direct+sendA-E全件');
	const [direct, a, bb, c] = b.contributions;
	assert.deepEqual([direct.path, direct.live, direct.gainDb], ['direct', true, 0]);
	assert.deepEqual([a.path, a.tap, a.levelDb, a.gainDb], ['sendA', 'post', -6, -6]);
	assert.deepEqual([bb.path, bb.tap, bb.levelDb, bb.gainDb], ['sendB', 'pre', 3, 3]);
	assert.equal(c.live, false); assert.equal(c.reason, '未割当');
	assert.equal(b.busFaderDb, 0); assert.equal(b.busAudible, true);
	const text = E.formatMicTxGainBreakdown(b);
	for (const t of ['direct[Master', 'sendA[Bus->Master tap=post-fader level=-6.0dB', 'sendB[Bus->Master tap=pre-fader level=3.0dB', 'Bus[フェーダー0.0dB 可聴', '合算実効']) {
		assert.ok(text.includes(t), t);
	}
	// Log wiring: change-record and debug section both emit breakdown.
	assert.match(engine, /formatMicTxGainBreakdown\(breakdown\)/);
	assert.match(debugSection, /送信ゲイン寄与: \$\{formatMicTxGainBreakdown\(studioEngine\.txGainBreakdown\(\)\)\}/);
	assert.match(debugSection, /段別ピーク実測: 入力.*Bus.*Master/s);
});

test('C: 既知信号 — 表示合算dBと送信PCM dBが一致（同信号線形合算）', () => {
	// Known signal: sine peak -20dBFS. Direct 0dB + sendA post 0dB
	// through Bus 0dB + Master 0dB => two coherent unity paths.
	const b = E.micTxGainBreakdown(configs(withSends(send())), 100);
	assert.ok(Math.abs(b.combinedDb - 20 * Math.log10(2)) < 1e-9, `combined ${b.combinedDb}`);
	const peakIn = 10 ** (-20 / 20);
	const pcm = Array.from({length: 960}, (_, i) => peakIn * Math.sin((2 * Math.PI * i) / 48));
	const pathGain = (c) => (c.live ? 10 ** (c.gainDb / 20) : 0);
	const tx = pcm.map((x) => x * b.contributions.reduce((sum, c) => sum + pathGain(c), 0));
	const peakTxDb = 20 * Math.log10(Math.max(...tx.map(Math.abs)));
	assert.ok(Math.abs(peakTxDb - (-20 + b.combinedDb)) < 0.01, `PCM ${peakTxDb} vs 表示 ${-20 + b.combinedDb}`);
	// io証拠形: 表示フェーダー全0でも live path が複数なら実効は0を超える。
	// direct+sendA+sendB+sendC (all unity) = +12.04dB ≒ io実効12.0dB。
	const ioShape = E.micTxGainBreakdown(configs(withSends(send(), send(), send())), 100);
	assert.ok(Math.abs(ioShape.combinedDb - 12.04) < 0.01, `io形 ${ioShape.combinedDb}`);
	assert.equal(E.effectiveMicTxGainDb(configs(withSends(send(), send(), send())), 100), ioShape.combinedDb);
	// Muted fixed: direct/post silent, pre-fader send still named live.
	const muted = E.micTxGainBreakdown(
		configs({muted: true, ...withSends(send(), send({preFader: true}))}), 100);
	assert.equal(muted.contributions[0].live, false);
	assert.equal(muted.contributions[1].live, false);
	assert.equal(muted.contributions[2].live, true);
	assert.equal(muted.combinedDb, 0);
});

test('D: 永続ログから最新エラー・件数（再起動後fixture）', () => {
	// Fixture = persisted entries as they survive restart (in-memory
	// lastError is gone). Includes io形: ResizeObserver多数+Discord接続エラー。
	const persisted = [
		'2026-12-22T18:00:00.000Z セッション開始（ログイン後の行動ログ記録開始）',
		'2026-12-22T18:01:00.000Z エラー 未捕捉エラー: ResizeObserver loop completed with undelivered notifications',
		'2026-12-22T18:01:01.000Z エラー 未捕捉エラー: ResizeObserver loop completed with undelivered notifications',
		'2026-12-22T18:02:00.000Z エラー Discordボイス: Discordボイスサーバーへ接続できません',
		'2026-12-22T18:03:00.000Z ミキサーボタン（トグル）',
	];
	const summary = summarizeDebugErrors(persisted);
	assert.equal(summary.total, 3);
	assert.match(summary.latest, /接続できません/);
	assert.equal(summary.resizeObserverLoopCount, 2);
	assert.equal(summarizeDebugErrors([]).latest, null);
	assert.ok(isResizeObserverLoopMessage('ResizeObserver loop limit exceeded'));
	// Wiring: getLastDebugError falls back to persistent scan; section
	// shows counts and only claims 記録なし when total is really 0.
	assert.match(debugLogger, /summarizeDebugErrors\(loadDebugActionLog\(\)\)\.latest/);
	assert.match(debugSection, /getDebugErrorSummary\(\)/);
	assert.match(debugSection, /永続行動ログ内エラー\$\{errorSummary\.total\}件/);
	assert.doesNotMatch(debugSection, /記録なし（エンジン・行動ログともエラー未記録）/);
});

test('D: ResizeObserver反復は集約し未捕捉エラーとして反復記録しない', () => {
	assert.match(debugLogger, /isResizeObserverLoopMessage\(message\)/);
	assert.match(debugLogger, /resizeObserverLoopSessionCount\+\+/);
	assert.match(debugLogger, /ResizeObserver loop集約/);
	// Only the first occurrence per session appends to the persistent log.
	assert.match(debugLogger, /if \(!resizeObserverLoopRecorded\)/);
});
