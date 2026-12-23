// add45 (io実機「ASIO選んでも何が起こってるかわからない・音が乗る
// ときと乗らないときがある」+ 入力不安定切り分け + 切り替え状態名指し):
// 選択だけでは接続中/フレーム未着/停止/無音/音あり/エラーが区別できず、
// エラーは上書きされるlastErrorのみ、同一ドライバ再選択は死んだ
// セッションでも無言no-op、ジッタ再同期の破棄も無記録だった。
// 実測カウンタによる分類・画面表示・再接続・切替名指しを固定する。
// 実ASIOドライバでの実機確認は分離未閉。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {asioContentionGuidance, classifyAsioSignal, formatAsioStatus} from './callUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const engine = readFileSync(join(here, 'engine.ts'), 'utf8');
const panel = readFileSync(join(here, 'StudioPanel.tsx'), 'utf8');
const main = readFileSync(join(here, '../../../../../fluxer_desktop/src/main/AsioInput.ts'), 'utf8');
const preload = readFileSync(join(here, '../../../../../fluxer_desktop/src/preload/index.ts'), 'utf8');

const slice = (src, start, end) => {
	const from = src.indexOf(start);
	assert.notEqual(from, -1, `missing: ${start}`);
	const to = src.indexOf(end, from);
	assert.notEqual(to, -1, `missing end: ${end}`);
	return src.slice(from, to);
};

test('ASIO分類: 接続中/待機/未接続/エラーを名指しする', () => {
	assert.equal(classifyAsioSignal({phase: 'idle'}).state, 'idle');
	assert.equal(classifyAsioSignal({phase: 'waiting'}).label, '待機中');
	assert.equal(classifyAsioSignal({phase: 'connecting'}).label, '接続中…');
	const err = classifyAsioSignal({phase: 'error', error: 'stage=start asioError=-1000'});
	assert.equal(err.state, 'error');
	assert.match(err.detail, /stage=start/);
});

test('ASIO分類: フレーム未着とフレーム停止を無音と分ける', () => {
	// 接続直後はフレーム待ち、2秒超でフレーム未着（ドライバ側切り分け）。
	assert.equal(
		classifyAsioSignal({phase: 'connected', framesReceived: 0, connectedForMs: 500}).state,
		'connecting',
	);
	const noFrames = classifyAsioSignal({phase: 'connected', framesReceived: 0, connectedForMs: 5000});
	assert.equal(noFrames.state, 'no-frames');
	assert.match(noFrames.detail, /届いていません/);
	// 一度届いて止まったら停止（再接続で復旧を試せる）。
	const stalled = classifyAsioSignal({
		phase: 'connected',
		framesReceived: 100,
		lastFrameAgeMs: 3500,
		recentPeakDbfs: -20,
	});
	assert.equal(stalled.state, 'stalled');
	assert.match(stalled.detail, /3\.5秒/);
});

test('ASIO分類: 無音（フレーム着・捕捉ch無音）と音ありを実測ピークで分ける', () => {
	const silent = classifyAsioSignal({
		phase: 'connected',
		framesReceived: 100,
		lastFrameAgeMs: 10,
		recentPeakDbfs: -Infinity,
	});
	assert.equal(silent.state, 'silent');
	assert.match(silent.detail, /捕捉チャンネルが無音/);
	const signal = classifyAsioSignal({
		phase: 'connected',
		framesReceived: 100,
		lastFrameAgeMs: 10,
		recentPeakDbfs: -18.4,
	});
	assert.equal(signal.state, 'signal');
	assert.match(signal.detail, /-18\.4dBFS/);
	// -70dBFS級は音ありにしない（緑表示が可聴証明でないのと同じ線引き）。
	assert.equal(
		classifyAsioSignal({phase: 'connected', framesReceived: 100, lastFrameAgeMs: 10, recentPeakDbfs: -70}).state,
		'silent',
	);
});

test('ASIO不安定切り分け: 停止回数・ドライバ破棄・再同期を実測で名指しする', () => {
	const unstable = classifyAsioSignal({
		phase: 'connected',
		framesReceived: 100,
		lastFrameAgeMs: 10,
		recentPeakDbfs: -20,
		stallCount: 2,
		nativeDroppedFrames: 30,
		resyncCount: 4,
	});
	assert.equal(unstable.state, 'signal-unstable');
	assert.deepEqual(unstable.instability, ['フレーム停止2回', 'ドライバ側破棄30フレーム', '遅延再同期4回']);
	const line = formatAsioStatus({
		phase: 'connected',
		driverName: 'RME Fireface',
		inputChannelNames: ['Analog 1', 'Analog 2'],
		nativeSampleRate: 44100,
		bufferSize: 256,
		framesReceived: 100,
		nativeBufferSwitchCount: 90,
		lastFrameAgeMs: 10,
		recentPeakDbfs: -20,
		nativeDroppedFrames: 30,
	});
	assert.match(line, /ASIO 音あり（不安定）/);
	assert.match(line, /driver=RME Fireface/);
	assert.match(line, /ch=Analog 1, Analog 2（先頭2ch捕捉）/);
	assert.match(line, /44100Hz→48000Hz変換/);
	assert.match(line, /buffer=256/);
	assert.match(line, /bufferSwitch=90/);
});

test('ASIO切替名指し: 切替中/完了/失敗/中止/待機/離脱を画面状態とログへ残す', () => {
	const connect = slice(engine, 'private async connectAsioInput(', '\t// IN selector device wiring');
	assert.match(connect, /ASIO切替中: \$\{switchFrom \?\? '未接続'\} → driverId=/);
	assert.match(connect, /ASIO切替完了: \$\{switchFrom \?\? '未接続'\} → \$\{session\.driverName\}/);
	assert.match(connect, /ASIO切替失敗:/);
	assert.match(connect, /ASIO切替中止（新しい選択が優先）/);
	assert.match(connect, /setAsioPhase\('connecting'/);
	assert.match(connect, /setAsioPhase\('connected'/);
	assert.match(connect, /setAsioPhase\('error'/);
	assert.match(connect, /setAsioPhase\('waiting'/);
	// ASIOから離れる切替も名指しし、古い状態表示を残さない。
	assert.match(engine, /ASIO切替: \$\{this\.asioStatusDriverName \?\? 'ASIO'\} → \$\{source\}/);
	// エラー状態はlastError上書きで消えず、次選択まで保持される。
	assert.match(connect, /setAsioPhase\('error', session\.driverId, session\.driverName, this\.lastError\)/);
});

test('ASIO再接続: 死んだセッションの再選択と再接続ボタンで復旧を試せる', () => {
	const connect = slice(engine, 'private async connectAsioInput(', '\t// IN selector device wiring');
	// フレームが流れている間だけ同一ドライバを維持し、停止時は再開始。
	assert.match(connect, /if \(ageMs < ASIO_STALL_MS\) return;/);
	assert.match(connect, /ASIO再接続（フレーム停止のため）/);
	assert.match(engine, /async reconnectAsioInput\(\): Promise<void>/);
	assert.match(engine, /ASIO再接続要求:/);
	assert.match(panel, /studioEngine\.reconnectAsioInput\(\)/);
	assert.match(panel, /asio-reconnect/);
});

test('ASIO実測記録: 初フレーム/音あり/停止/復旧/無音継続/不安定をログへ残す', () => {
	const schedule = slice(engine, 'private scheduleAsioFrame(', '\tprivate async joinAsioConnect');
	assert.match(schedule, /ASIO初フレーム:/);
	assert.match(schedule, /ASIO音あり確認:/);
	assert.match(schedule, /ASIOフレーム復旧:/);
	// 再同期破棄（可聴ギャップ）を数える。
	assert.match(schedule, /session\.resyncCount\+\+/);
	assert.match(schedule, /session\.invalidFrameCount\+\+/);
	const watchdog = slice(engine, 'private asioWatchdogTick(', '\t// ASIO teardown');
	assert.match(watchdog, /ASIOフレーム停止:/);
	assert.match(watchdog, /ASIO無音継続:/);
	assert.match(watchdog, /ASIO入力不安定:/);
	assert.match(watchdog, /bufferSwitch=/);
	assert.match(engine, /session\.watchdog = setInterval\(\(\) => this\.asioWatchdogTick\(session\), 500\)/);
});

test('ASIO統計配線: mainが無フレーム時もbufferSwitch統計を送る', () => {
	assert.match(main, /asio-input:stats/);
	assert.match(main, /lastStatsSentAtMs >= 500/);
	assert.match(preload, /onAsioInputStats/);
	assert.match(preload, /asio-input:stats/);
	assert.match(engine, /api\.onAsioInputStats/);
	assert.match(engine, /session\.nativeBufferSwitchCount = stats\.bufferSwitchCount/);
	assert.match(engine, /session\.nativeDroppedFrames = stats\.droppedFrames/);
});

test('ASIO画面表示: 予約行に状態と再接続を出し高さを変えない', () => {
	assert.match(panel, /studioEngine\.asioStatus\(\)/);
	assert.match(panel, /asio-status/);
	assert.match(panel, /ASIO \$\{asioStatus\.signal\.label\}/);
	assert.match(panel, /formatAsioStatus\(asioStatus\)/);
	// IOセクション高さ72・状態行20は従来の予約行と同一（ガタつきなし）。
	assert.match(panel, /sectionStyle, height: 72/);
	assert.match(panel, /height: 20, marginBottom: 2, display: 'flex'/);
	// 250msポーリングはASIO選択時のみ。
	assert.match(panel, /if \(!asioSelected\) return;/);
});

test('OBS競合切り分け: 排他占有stageに切り分け手順を付け、犯人を断定しない', () => {
	for (const stage of ['stage=init', 'stage=create-buffers', 'stage=start', 'stage=driver-start-timeout']) {
		const guidance = asioContentionGuidance(`ASIO入力接続失敗: ${stage} asioError=-1000`);
		assert.match(guidance, /OBS・DAW等の他アプリが占有している可能性/);
		assert.match(guidance, /サンプルレート／バッファサイズを揃えてから再接続/);
	}
	// 競合と無関係な失敗へは付けない。
	assert.equal(asioContentionGuidance('stage=unsupported-sample-type type=20'), null);
	assert.equal(asioContentionGuidance(null), null);
	// 接続失敗・フレーム停止・リセットの各面へ配線される。
	assert.match(engine, /asioContentionGuidance\(rawMessage\)/);
	assert.match(engine, /ASIO_STALL_CONTENTION_HINT/);
	// フレーム未着/停止の画面detailも競合可能性を名指しする。
	assert.match(
		classifyAsioSignal({phase: 'connected', framesReceived: 0, connectedForMs: 5000}).detail,
		/OBS・DAW等の他アプリ占有/,
	);
	assert.match(
		classifyAsioSignal({phase: 'connected', framesReceived: 10, lastFrameAgeMs: 4000}).detail,
		/OBS・DAW等の競合/,
	);
});
