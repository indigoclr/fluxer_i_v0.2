// SPDX-License-Identifier: AGPL-3.0-or-later
// add43 VST3クラッシュ分離 + kNoInterface（io build36実機）:
// Waves以外はエラー-2147467262（=0x80004002=kNoInterface確定）、
// Wavesは応答なしで操作不可。認可状態は不明であり断定しない。
// 子作業A（Rust完全性: Handler2/requestOpenEditor私的ビット、
// tresultデコード、createInstanceフォールバック）と子作業B
// （別プロセス化: Vst3HostMain + utilityProcess、
// stage=hostCrash/hostTimeout/hostRestarted）の成果物は最終形を
// 想定して固定する。A/B未完の間はその節だけが落ちる。
// 子作業C（renderer）: 私的ビット1<<16で既存エディタ経路を開く、
// ホスト分離エラーはstatus=error+bypass+自動再接続最大1回、
// kNoInterfaceはhost-error分類で認可断定しない文面。
// OK回帰禁止: 標準プラグイン/トークン/none表示/警告なし/PTTは
// 本変更の対象外であり、ここでは標準プラグイン計算と既存分類の
// 不変だけを固定する。
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

import {dynTransferDb, eqResponseDb, vstFailureGuidance} from './pluginUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const readRoot = (p) => readFileSync(join(root, p), 'utf8');

function walk(dir, suffix) {
	if (!existsSync(dir)) return [];
	const out = [];
	for (const entry of readdirSync(dir, {withFileTypes: true})) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(full, suffix));
		else if (entry.name.endsWith(suffix)) out.push(full);
	}
	return out;
}

const engine = readRoot('fluxer_app/src/features/voice/studio2/engine.ts');
const sliceBetween = (text, start, end) => {
	const from = text.indexOf(start);
	assert.ok(from >= 0, `found: ${start}`);
	const to = end ? text.indexOf(end, from + start.length) : text.length;
	assert.ok(to > from, `found end after ${start}: ${end}`);
	return text.slice(from, to);
};

// ---- pluginUiCore: kNoInterface classification (real import) -------------

test('kNoInterface (-2147467262) is host-error, never an authorization verdict', () => {
	for (const message of [
		'stage=createInstance プラグインを起動できません（結果 -2147467262）',
		'stage=initialize kNoInterface',
		'結果 0x80004002',
		// Even with licence wording present, kNoInterface wins.
		'ライセンス確認中に kNoInterface (-2147467262)',
	]) {
		const guidance = vstFailureGuidance(message, true);
		assert.equal(guidance.kind, 'host-error', message);
		assert.match(guidance.text, /実装していない/, 'plain meaning: unimplemented interface');
		assert.match(guidance.text, /kNoInterface/);
		assert.match(guidance.text, /判定していません/, 'no authorization verdict');
		assert.doesNotMatch(guidance.text, /未認可です|認可が通っていません|認可されていません/);
	}
});

test('host isolation stages are host-error with bypass + at most one reconnect', () => {
	for (const stage of ['hostCrash', 'hostTimeout', 'hostRestarted']) {
		const guidance = vstFailureGuidance(`stage=${stage} VST3ホストが停止しました`, true);
		assert.equal(guidance.kind, 'host-error', stage);
		assert.match(guidance.text, /素通り/, 'audio bypass is stated');
		assert.match(guidance.text, /最大1回/, 'bounded reconnect is stated');
		assert.match(guidance.text, /判定していません/);
	}
});

test('existing vstFailureGuidance classifications are unchanged', () => {
	assert.equal(vstFailureGuidance('stage=classNotFound 列挙 0 クラス', true).kind, 'possible-authorization');
	assert.equal(vstFailureGuidance('stage=enumerate 0クラス', true).kind, 'possible-authorization');
	assert.match(vstFailureGuidance('stage=classNotFound', true).text, /可能性/);
	assert.equal(vstFailureGuidance('stage=initialize 結果 -1', true).kind, 'host-error');
	assert.equal(vstFailureGuidance('stage=load win32Error=126', true).kind, 'host-error');
	assert.equal(vstFailureGuidance(null, false).kind, 'missing-class-id');
	assert.match(vstFailureGuidance(null, false).text, /認可の問題ではありません/);
	// Missing classId still wins over a kNoInterface message.
	assert.equal(vstFailureGuidance('kNoInterface -2147467262', false).kind, 'missing-class-id');
});

test('standard plugin math is untouched (OK regression guard)', () => {
	assert.equal(eqResponseDb([], 1000), 0);
	assert.equal(dynTransferDb({kind: 'iLIMIT', threshold: -6, knee: 0}, 0), -6);
	assert.equal(dynTransferDb({kind: 'iLIMIT', threshold: -6, knee: 0}, -12), -12);
});

// ---- engine: requestOpenEditor private bit -> existing editor path -------

test('restart-flags poll picks up private bit 1<<16, reload mask unchanged and first', () => {
	const poll = sliceBetween(engine, '.vstRestartFlags?.({instanceId})', 'runtime.instanceId === null');
	assert.match(poll, /RESTART_RELOAD_MASK = 0b11/, 'existing reload/io-changed mask unchanged');
	assert.match(poll, /REQUEST_OPEN_EDITOR_BIT = 1 << 16/, 'private requestOpenEditor bit');
	assert.match(poll, /IComponentHandler2\.requestOpenEditor/);
	assert.match(poll, /flags & RESTART_RELOAD_MASK/);
	assert.match(poll, /flags & REQUEST_OPEN_EDITOR_BIT/);
	assert.match(poll, /this\.vstInserts\.get\(key\) !== runtime/, 'stale runtime guard');
	// Reload is handled before the editor request (instance disposal race).
	assert.ok(
		poll.indexOf('retryVstInsert') < poll.indexOf('openVstEditorOnRequest'),
		'reload retry precedes editor open',
	);
});

test('editor open reuses vstOpenEditor with hasEditor/instanceId guard, failure to runtime.error', () => {
	const open = sliceBetween(engine, 'private async openVstEditorOnRequest', 'private pruneVstInserts');
	assert.match(open, /runtime\.instanceId === null \|\| !runtime\.hasEditor/, 'guard before opening');
	assert.match(open, /api\.vstOpenEditor\(\{/);
	assert.match(open, /instanceId: runtime\.instanceId/);
	assert.match(open, /title: pluginName\.replace\(\/\^VST3:\?\/, ''\)/, 'same title shape as panel');
	assert.match(open, /runtime\.error =/, 'failure surfaces on runtime.error');
	// An editor that will not open must not bypass a working plugin.
	assert.doesNotMatch(open, /runtime\.status = 'error'/);
});

// ---- engine: host isolation errors, bypass, one automatic reconnect ------

test('host isolation detection covers hostCrash/hostTimeout/hostRestarted', () => {
	const detect = sliceBetween(engine, 'function isVstHostIsolationError', 'export interface SafetyValveTrackState');
	assert.match(detect, /stage=hostCrash/);
	assert.match(detect, /stage=hostTimeout/);
	assert.match(detect, /stage=hostRestarted/);
});

test('process-path host isolation error: status=error, bypass, one reconnect', () => {
	const processPath = sliceBetween(engine, '.vstProcess!({instanceId: runtime.instanceId', 'runtime.worklet = worklet');
	assert.match(processPath, /runtime\.status = 'error'/, 'surfaced as error status');
	assert.match(processPath, /worklet\.port\.postMessage\(\{type: 'bypass', value: true\}\)/, 'audio bypasses');
	assert.match(
		processPath,
		/if \(isVstHostIsolationError\(runtime\.error\)\) \{\s*this\.scheduleVstAutoRetry\(key, runtime\);/,
		'hostCrash during process spends the automatic reconnect',
	);
});

test('restart-flags host isolation error: status=error, bypass, one reconnect', () => {
	const poll = sliceBetween(engine, '.vstRestartFlags?.({instanceId})', 'runtime.instanceId === null');
	assert.match(poll, /isVstHostIsolationError\(message\)/);
	assert.match(poll, /runtime\.status = 'error'/);
	assert.match(poll, /runtime\.error = message/);
	assert.match(poll, /\{type: 'bypass', value: true\}/);
	assert.match(poll, /this\.scheduleVstAutoRetry\(key, runtime\)/);
	// Older hosts without restartFlags keep the silent manual-retry path.
	assert.match(poll, /older host without restartFlags/);
});

test('instantiate failure (incl. hostCrash) uses the same single reconnect', () => {
	const instantiateCatch = sliceBetween(engine, "runtime.status = 'running';", 'private scheduleVstAutoRetry');
	assert.match(instantiateCatch, /runtime\.status = 'error'/);
	assert.match(instantiateCatch, /this\.scheduleVstAutoRetry\(key, runtime\)/);
});

test('automatic reconnect is bounded: autoRetried flag + slot budget, no infinite retry', () => {
	const schedule = sliceBetween(engine, 'private scheduleVstAutoRetry', 'private async openVstEditorOnRequest');
	assert.match(schedule, /autoRetried/, 'existing per-runtime flag kept');
	assert.match(schedule, /if \(rt\.autoRetried\) return;/);
	assert.match(schedule, /vstAutoRetryUsed\.has\(budgetKey\)/, 'budget survives dispose/rebuild');
	assert.match(schedule, /vstAutoRetryUsed\.add\(budgetKey\)/);
	assert.match(schedule, /window\.setTimeout/);
	assert.match(schedule, /\}, 2000\);/);
	assert.match(schedule, /this\.vstInserts\.get\(key\) === runtime && runtime\.status === 'error'/);
	// The budget check must precede scheduling, or a crashing host loops.
	assert.ok(
		schedule.indexOf('vstAutoRetryUsed.has') < schedule.indexOf('window.setTimeout'),
		'budget checked before scheduling',
	);
	// Manual retry replenishes; a sustained successful run replenishes.
	const retry = sliceBetween(engine, 'retryVstInsert(trackId: string', 'vstInsertStatus(');
	assert.match(retry, /vstAutoRetryUsed\.delete\(budgetKey\)/);
	assert.match(engine, /successfulProcessBlocks === 512/);
	assert.match(engine, /vstAutoRetryUsed\.delete\(`\$\{key\}\|\$\{runtime\.signature\}`\)/);
});

// ---- child B final form: separate host process ---------------------------

test('B: Vst3HostMain.ts exists as the isolated host entry', () => {
	const candidates = walk(join(root, 'fluxer_desktop', 'src'), 'Vst3HostMain.ts');
	assert.ok(candidates.length >= 1, 'fluxer_desktop/src/**/Vst3HostMain.ts exists');
	const main = readFileSync(candidates[0], 'utf8');
	assert.ok(main.length > 0, 'Vst3HostMain.ts is not empty');
	assert.match(main, /vst3-host|enumerateClasses|instantiate|processBlock/, 'host main drives the native host');
});

test('B: main process forks the VST3 host via utilityProcess', () => {
	const mainFiles = walk(join(root, 'fluxer_desktop', 'src', 'main'), '.ts');
	const forkSite = mainFiles.find((file) => {
		const text = readFileSync(file, 'utf8');
		return /utilityProcess/.test(text) && /Vst3HostMain|Vst3Host|vst3-host/.test(text);
	});
	assert.ok(forkSite, 'a main-process file forks the VST3 host with utilityProcess');
	assert.match(readFileSync(forkSite, 'utf8'), /utilityProcess\.fork\(/);
});

test('B: host isolation stages are emitted by the VST3 main-process files', () => {
	const vstMain = walk(join(root, 'fluxer_desktop', 'src', 'main'), '.ts')
		.filter((file) => basename(file).startsWith('Vst3'))
		.map((file) => readFileSync(file, 'utf8'))
		.join('\n');
	assert.match(vstMain, /stage=hostCrash/);
	assert.match(vstMain, /stage=hostTimeout/);
	assert.match(vstMain, /stage=hostRestarted/);
});

// ---- child A final form: Rust completeness --------------------------------

const rust = walk(join(root, 'fluxer_desktop', 'native', 'vst3-host', 'src'), '.rs')
	.map((file) => readFileSync(file, 'utf8'))
	.join('\n');
const libRs = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');

test('A: IComponentHandler2 with requestOpenEditor raising private bit 1<<16', () => {
	assert.match(rust, /IID_COMPONENT_HANDLER2|IComponentHandler2|ComponentHandler2/, 'Handler2 IID/vtable present');
	assert.match(rust, /request_open_editor|requestOpenEditor/, 'requestOpenEditor implemented');
	assert.match(rust, /1\s*<<\s*16|1u32\s*<<\s*16|0x1_?0000|65536/, 'private bit 1<<16 set for the renderer poll');
});

test('A: tresult values are decoded to names including kNoInterface', () => {
	assert.match(rust, /kNoInterface/, 'decoded name kNoInterface is emitted, not just the numeric code');
	assert.match(
		rust,
		/(tresult|Tresult)[^\n]{0,80}(name|decode|describe|label)|(name|decode|describe|label)[^\n]{0,80}(tresult|Tresult)/i,
		'a tresult decode/name helper exists',
	);
	assert.match(rust, /-2147467262|0x80004002/i, 'kNoInterface numeric value is pinned');
});

test('A: createInstance falls back via IID_FUNKNOWN when IComponent is refused', () => {
	const instantiate = sliceBetween(libRs, 'pub fn instantiate', 'pub fn process_block');
	assert.match(instantiate, /create_instance/, 'component creation stays in instantiate');
	// The fallback may live in a helper instantiate calls; either way the
	// kNoInterface -> IID_FUNKNOWN creation + queryInterface path exists.
	const fallback = sliceBetween(libRs, 'create_instance_with_fallback', 'pub fn instantiate');
	assert.match(fallback, /K_NO_INTERFACE/, 'fallback triggers on kNoInterface');
	assert.match(fallback, /IID_FUNKNOWN/, 'FUnknown fallback creation/query is wired');
	assert.match(fallback, /\.query\(iid\)|query_interface/, 'requested interface is queried from the fallback object');
	assert.match(instantiate, /create_instance_with_fallback\(/, 'instantiate uses the fallback path');
});
