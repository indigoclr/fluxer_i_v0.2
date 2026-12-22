// 全部修正A（音声エンジン核）: 安全弁実配線 / iGATE真ゲート / iLIMIT真
// リミッター / iCOMP下限クランプ / 固定モノunity / プレビュー孤児 /
// 固定モノ二重入力 / 入力音量エンジン購読 / Master・Bus preamp除去 /
// 追加入力未接続状態 / 48kHzガード。
// 数値モデルは core.mjs の実DSPプロセッサを実走させる（workletは同一
// 数学を実装し、配線はソースで固定する。AudioContextはnodeで不可）。
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import * as C from './core.mjs';
import {dynTransferDb} from './pluginUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const engine = readFileSync(join(here, 'engine.ts'), 'utf8');
const workletPath = join(here, 'dynamics.worklet.js');
const worklet = existsSync(workletPath) ? readFileSync(workletPath, 'utf8') : '';

async function pureBlock(name) {
	const block = engine.match(new RegExp(`// \\[${name}:start\\][\\s\\S]*?// \\[${name}:end\\]`))?.[0];
	assert.ok(block, `engine.ts keeps the [${name}] block`);
	const p = join(mkdtempSync(join(tmpdir(), 'studio2-a24-')), `${name}.mts`);
	writeFileSync(p, block);
	return import(pathToFileURL(p).href);
}
const peak = (xs) => Math.max(...xs.map((v) => Math.abs(v)));
const constSig = (v, n = 48000) => new Array(n).fill(v);

test('iGATE真ゲート: レンジ-∞はゲイン0・GR-∞、開時はunity、レンジ-20は-20dB', () => {
	const gate = C.createGateProcessor({thresholdDb: -40, rangeDb: -Infinity, attackMs: 1, releaseMs: 10});
	const quiet = gate.process([constSig(0.001)]); // -60dB < threshold
	assert.equal(peak(quiet.channels[0].slice(-4800)), 0, 'closed gate with range -∞ is exact silence');
	assert.equal(quiet.grDb, -Infinity, 'GR matches range -∞');
	const loud = gate.process([constSig(0.5)]);
	assert.ok(Math.abs(peak(loud.channels[0].slice(-4800)) - 0.5) < 0.001, 'open gate passes unity');
	assert.ok(Math.abs(loud.grDb) < 0.1, 'open GR ~0');
	const ranged = C.createGateProcessor({thresholdDb: -40, rangeDb: -20, attackMs: 1, releaseMs: 10});
	const closed = ranged.process([constSig(0.001)]);
	assert.ok(Math.abs(peak(closed.channels[0].slice(-4800)) - 0.0001) < 0.00001, 'range -20dB attenuation');
	assert.ok(Math.abs(closed.grDb + 20) < 0.5, 'GR = range when closed');
	// 伝達曲線も-∞（-100で止まらない）
	assert.equal(dynTransferDb({kind: 'iGATE', threshold: -40, range: -100, knee: 0}, -50), -Infinity);
	assert.equal(dynTransferDb({kind: 'iGATE', threshold: -40, range: -20, knee: 0}, -50), -70);
	// エンジン/worklet配線: コンプ流用＋並列フロアではない
	assert.match(worklet, /registerProcessor\('studio-gate'/);
	assert.doesNotMatch(engine, /floor\.gain\.value = rangeDb/);
});

test('iLIMIT真リミッター: 天井厳守・ゲイン-∞〜+48・attack0.01/release1下限', () => {
	const lim = C.createLimiterProcessor({gainDb: 24, ceilingDb: -1, attackMs: 0, releaseMs: 0});
	assert.equal(lim.params.attackMs, 0.01, 'attack DSP clamp 0.01ms');
	assert.equal(lim.params.releaseMs, 1, 'release DSP clamp 1ms');
	const out = lim.process([constSig(0.5), constSig(-0.5)]);
	const ceiling = 10 ** (-1 / 20);
	assert.ok(peak(out.channels[0]) <= ceiling + 1e-9, `ceiling held from first sample: ${peak(out.channels[0])}`);
	assert.ok(peak(out.channels[1]) <= ceiling + 1e-9);
	assert.ok(Math.abs(peak(out.channels[0].slice(-4800)) - ceiling) < 0.01, 'driven to ceiling');
	assert.ok(out.grDb < -10, 'GR reported');
	const silent = C.createLimiterProcessor({gainDb: -Infinity, ceilingDb: -1});
	assert.equal(peak(silent.process([constSig(0.5)]).channels[0]), 0, 'gain -∞ is silence');
	assert.equal(C.createLimiterProcessor({gainDb: 99}).params.gainDb, 48, 'gain clamp +48');
	assert.match(worklet, /registerProcessor\('studio-limiter'/);
	assert.match(engine, /Math\.max\(0\.01, param\('attack'/);
	assert.match(engine, /Math\.max\(1, param\('release'/);
});

test('iCOMP attack/release 1ms下限DSPクランプ', () => {
	assert.deepEqual(C.clampCompAttackRelease(0.1, 0), {attackMs: 1, releaseMs: 1});
	assert.match(engine, /comp\.attack\.value = Math\.max\(1, param\('attack', 10\)\) \/ 1000/);
	assert.match(engine, /comp\.release\.value = Math\.max\(1, param\('release', 200\)\) \/ 1000/);
});

test('安全弁: insertOutタップ実測・0dBFS3秒ラッチ・Master除外・手動解除/購読API', () => {
	const v = new C.SafetyValve('bus');
	v.update({peakDbfs: 0, atMs: 0});
	assert.equal(v.update({peakDbfs: 0, atMs: 2999}).muted, false);
	assert.equal(v.update({peakDbfs: 0.5, atMs: 3000}).muted, true);
	assert.match(engine, /safetyAnalyser/, 'insertOut tap analyser exists');
	assert.match(engine, /insertOut\.connect\(n\.safetySplitter\)/, 'tap is post-insert pre-fader');
	assert.match(engine, /safetySplitter\.connect\(n\.safetyAnalyser, 0\)/, 'L measured separately');
	assert.match(engine, /safetySplitter\.connect\(n\.safetyAnalyserRight, 1\)/, 'R measured separately');
	assert.match(engine, /new SafetyValve\(/, 'engine runs the core safety valve');
	assert.match(engine, /manualResetSafetyValve\(/, 'manual reset API');
	assert.match(engine, /subscribeSafetyValve\(/, 'state subscription API');
	assert.match(engine, /safetyValveState\(/, 'state read API');
});

test('固定モノ基準: 片側入力・pre100%・fader0dB・pan中央でMasterピーク=入力ピーク左右同レベル', async () => {
	const chain = C.processTrackFrame({kind: 'fixed-mono', frame: {l: 0.8, r: 0}, inputPreampPercent: 100, faderDb: 0, pan: 0});
	assert.equal(chain.output.l, 0.8);
	assert.equal(chain.output.r, 0.8);
	assert.deepEqual(C.linearPanGains(0), {left: 1, right: 1}, 'linear pan center is unity');
	const M = await pureBlock('master-out-pure');
	const mono = M.masterOutStereoSignal({left: 0.4, right: 0.4, panLeft: 0, panRight: 0, masterPanLeft: -50, masterPanRight: 50, monoPan: 0});
	assert.equal(mono.left, 0.4, 'no -3dB equal-power loss at center');
	assert.equal(mono.right, 0.4);
	assert.deepEqual(M.linearPanGains(0), {left: 1, right: 1});
	assert.match(engine, /monoPanGainLeft/, 'graph uses linear mono pan gains, not StereoPanner');
	assert.match(engine, /createChannelMerger\(2\)/, 'mono pan feeds L/R merger');
});

test('プレビュー孤児解消: ensurePreview冪等・publish登録でpreview破棄・monitorでdestination制御・closePreview API', () => {
	assert.match(engine, /if \(this\.previewGraph\) \{/, 'ensurePreview is idempotent');
	assert.match(engine, /mode === 'publish'[\s\S]{0,300}handlePublishRegistered\(\)/, 'publish registration destroys preview');
	assert.match(engine, /handlePublishRegistered\(\): void \{[\s\S]{0,300}closePreview/, 'preview teardown on publish');
	assert.match(engine, /setPreviewMonitor\(/, 'monitor API');
	assert.match(engine, /masterOut\.disconnect\(this\.previewDestination\)/, 'monitor off disconnects destination');
	assert.match(engine, /closePreview\(keepTrackIds\?: Set<string>\): void \{/, 'closePreview wiring API kept');
});

test('固定モノ二重入力解消: 置換時に旧捕捉停止・単一所有', () => {
	assert.match(engine, /attachInputStream\('fixed-mono', mic\)/, 'preview mic owned by inputStreams');
	assert.match(engine, /private attachInputStream[\s\S]{0,1600}this\.stopInputStream\(trackId\)/, 'replace stops old capture');
	assert.doesNotMatch(engine, /this\.streams\.push\(mic\)/, 'no second unowned mic stream list');
});

test('入力音量はエンジン層購読（パネル有無不問）', () => {
	assert.match(engine, /VoiceSettings\.subscribe\(/, 'graph subscribes at engine layer');
	assert.match(engine, /getInputVolume\(\)/, 'reads single-owner input volume');
});

test('Master/Bus不要preamp配線・保存項目除去（互換読込は捨てる）', async () => {
	const P = await pureBlock('mic-preamp-pure');
	const saved = P.stripMicPreampForSave([
		{id: 'fixed-mono', inputPreampPercent: 180},
		{id: 'extra-stereo', inputPreampPercent: 150},
		{id: 'bus', inputPreampPercent: 150},
		{id: 'master', inputPreampPercent: 150},
	]);
	assert.ok(!('inputPreampPercent' in saved[0]));
	assert.equal(saved[1].inputPreampPercent, 150, 'extra keeps its preamp');
	assert.ok(!('inputPreampPercent' in saved[2]), 'bus preamp not saved');
	assert.ok(!('inputPreampPercent' in saved[3]), 'master preamp not saved');
	assert.equal(P.resolveMicPreampPercent('bus', 180, 60), 100);
	assert.equal(P.resolveMicPreampPercent('master', 180, 60), 100);
	assert.match(engine, /cfg\.kind === 'bus' \|\| cfg\.kind === 'master'[\s\S]{0,160}n\.input\.connect\(n\.insertIn\)/, 'bus/master chain bypasses preamp node');
});

test('追加入力既定ソース無音是正: 未接続状態API', () => {
	assert.match(engine, /inputSourceState\(/, 'connection state API');
	assert.match(engine, /'unconnected'/, 'unconnected state is explicit, not silent-by-default');
});

test('48kHzガード: 非48kで警告状態API', () => {
	assert.equal(C.sampleRateGuard(48000).ok, true);
	const bad = C.sampleRateGuard(44100);
	assert.equal(bad.ok, false);
	assert.ok(bad.warning.includes('44100'));
	assert.match(engine, /sampleRateStatus\(/, 'engine warning state API');
	assert.match(engine, /sampleRateGuard\(this\.ctx\.sampleRate\)/);
});
