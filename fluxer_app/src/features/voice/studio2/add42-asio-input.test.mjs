// add42 子作業E (io build35 NG「ASIO対応」): ASIO入力ソース統合の配線固定。
// 子DのネイティブAPI（listAsioDrivers/startAsioInput/onAsioInputFrame/
// onAsioInputError/stopAsioInput）を engine の単一入力入口と
// StudioPanel の extra-stereo INセレクタへ接続したことを固定する。
// 実ASIOドライバでの実機確認は分離未閉（この環境はLinux・ドライバなし）。
// OK回帰禁止: 固定入力exact・無言フォールバック禁止・追加入力none表示。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {asioSourceOf, assessAsioSupport, parseAsioSource} from './callUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const engine = readFileSync(join(here, 'engine.ts'), 'utf8');
const panel = readFileSync(join(here, 'StudioPanel.tsx'), 'utf8');

const slice = (src, start, end) => {
	const from = src.indexOf(start);
	assert.notEqual(from, -1, `missing: ${start}`);
	const to = src.indexOf(end, from);
	assert.notEqual(to, -1, `missing end: ${end}`);
	return src.slice(from, to);
};

test('ASIO配線: connectInputDeviceがdevice:asio:<CLSID>を受け単一入口へ接続する', () => {
	const clsid = '{12345678-1234-1234-1234-1234567890AB}';
	assert.equal(asioSourceOf(clsid), `device:asio:${clsid}`);
	assert.equal(parseAsioSource(`device:asio:${clsid}`), clsid);
	// extra-stereo専用。固定入力のexact所有（VoiceSettings）へは混ぜない。
	assert.match(engine, /parseAsioSource\(source\)/);
	assert.match(engine, /asioDriverId !== null && kind !== 'extra-stereo'/);
	assert.match(engine, /ASIO入力は追加入力（extra-stereo）専用です/);
	const connect = slice(engine, 'private async connectAsioInput(', '\t// IN selector device wiring');
	assert.match(connect, /api\.startAsioInput\(\{driverId\}\)/);
	assert.match(connect, /createMediaStreamDestination\(\)/);
	// 既存attachInputStream単一入口（OBS型単一チェーン維持）。
	assert.match(connect, /this\.attachInputStream\(trackId, destination\.stream\)/);
	assert.match(connect, /started\.sampleRate !== 48000/);
	assert.match(connect, /started\.channels !== 2/);
	// 無言フォールバック禁止: ASIO分岐にgetUserMedia/既定捕捉がない。
	assert.doesNotMatch(connect, /getUserMedia/);
	assert.match(connect, /ASIO入力接続失敗/);
	assert.match(connect, /既定デバイスへは切り替えません/);
	// デバッグログへ実ドライバ名・チャンネル名を記録する
	// (add45: 切替完了行へ統合し旧→新も名指し)。
	assert.match(connect, /ASIO切替完了: .*\$\{session\.driverName\}/);
	assert.match(connect, /channels=\$\{started\.inputChannelNames/);
});

test('ASIOフレーム: ジッタ吸収カーソルと遅延上限の再同期でスケジュールする', () => {
	const schedule = slice(engine, 'private scheduleAsioFrame(', '\t// ASIO extra input');
	assert.match(engine, /ASIO_JITTER_TARGET_SEC = 0\.04/);
	assert.match(engine, /ASIO_MAX_LATENCY_SEC = 0\.25/);
	assert.match(schedule, /frame\.sessionId !== session\.sessionId/);
	assert.match(schedule, /new Float32Array\(frame\.samples\)/);
	assert.match(schedule, /ctx\.createBuffer\(2, frames, 48000\)/);
	assert.match(schedule, /left\[i\] = interleaved\[i \* 2\]/);
	assert.match(schedule, /right\[i\] = interleaved\[i \* 2 \+ 1\]/);
	assert.match(schedule, /session\.cursor > now \+ ASIO_MAX_LATENCY_SEC/);
	assert.match(schedule, /session\.cursor = now \+ ASIO_JITTER_TARGET_SEC/);
	assert.match(schedule, /createBufferSource\(\)/);
	assert.match(schedule, /source\.connect\(session\.destination\)/);
	assert.match(schedule, /source\.start\(startAt\)/);
	assert.match(schedule, /session\.cursor = startAt \+ frames \/ 48000/);
});

test('ASIO世代・停止: 二重開始禁止、stale停止、stopInputStreamで購読解除', () => {
	// 同一ドライバ接続中は再開始しない。接続中への再選択はpendingへ合流。
	// add45保証移行: 同一ドライバ維持はフレームが流れている間だけ。
	// 停止したセッションの再選択は再接続する（無言no-op禁止）。
	assert.match(engine, /existing\.driverId === driverId && !existing\.stopped\) \{/);
	assert.match(engine, /if \(ageMs < ASIO_STALL_MS\) return;/);
	assert.match(engine, /asioPendingConnects\.get\('extra-stereo'\)/);
	assert.match(engine, /pendingAsio\?\.source === source\) return pendingAsio.promise/);
	// 世代ガード: 開いている間に新しい選択が来たら即停止して接続しない。
	const connect = slice(engine, 'private async connectAsioInput(', '\t// IN selector device wiring');
	assert.match(connect, /if \(stale\(\)\) \{[\s\S]*?stopNative\(\);[\s\S]*?return;/);
	// アプリ音声の後選択がpending ASIOに上書きされない。
	assert.match(engine, /async connectAppAudio[\s\S]*?inputConnectGenerations\.set\(\s*'extra-stereo'/);
	// stopInputStream（切替/─/アプリ音声/パネル閉の単一所有）がASIOも止める。
	const stop = slice(engine, 'private stopInputStream(', '\tprivate attachInputStream');
	assert.match(stop, /this\.stopAsioInput\(trackId\)/);
	const stopAsio = slice(engine, 'private stopAsioInput(', '\t// One ASIO frame');
	assert.match(stopAsio, /session\.unsubscribeFrame\(\)/);
	assert.match(stopAsio, /session\.unsubscribeError\(\)/);
	assert.match(stopAsio, /stopAsioInput\?\.\(\{sessionId: session\.sessionId\}\)/);
	assert.match(stopAsio, /this\.asioInputs\.delete\(trackId\)/);
	// ─選択は既存どおりstopInputStreamへ落ちる（none表示・警告なし回帰）。
	assert.match(engine, /if \(source === '─'\) \{[\s\S]*?this\.stopInputStream\(trackId\)/);
	assert.match(engine, /source === '─' \? null : '入力ソースが未接続です'/);
});

test('ASIOエラー: 名前付きで停止し既定へフォールバックしない', () => {
	const connect = slice(engine, 'private async connectAsioInput(', '\t// IN selector device wiring');
	assert.match(connect, /api\.onAsioInputError\(/);
	assert.match(connect, /ASIO入力エラー（\$\{session\.driverName\}）/);
	assert.match(connect, /this\.stopInputStream\(trackId\)/);
	// ネイティブ部品なしも名前付きエラー（見せかけ接続なし）。
	assert.match(connect, /ASIO入力を利用できません（ネイティブ部品がありません）/);
});

test('ASIO保存復元: sanitizeがextra-stereoのASIOソースだけを通し再表示リトライ対象', () => {
	assert.match(engine, /\/\^device:\(audioinput\|audiooutput\|asio\):\(\.\*\)\$\//);
	assert.match(engine, /dev\[1\] === 'asio' && fallback\.kind !== 'extra-stereo'/);
	// 復元経路: ensurePreview/retryMissingDeviceInputsはdevice:全般を
	// connectInputDeviceへ再適用するのでASIOも同じ対象になる。
	assert.match(engine, /retryMissingDeviceInputs\(configs\)/);
	const retry = slice(engine, 'private retryMissingDeviceInputs(', '\t// 追加入力へアプリ音声');
	assert.match(retry, /desired\.startsWith\('device:'\)/);
	assert.match(retry, /this\.connectInputDevice\(cfg\.kind, desired\)/);
});

test('ASIO UI: 実列挙がある時だけoptgroupを出し、接続成功後のみ保存する', () => {
	// 判定はcallUiCoreの実測ゲート（非Windows/ドライバ無しは出さない）。
	assert.equal(assessAsioSupport({platform: 'linux', nativeBridge: true, drivers: [{id: '{A}', name: 'X'}]}).state, 'unsupported');
	assert.equal(assessAsioSupport({platform: 'win32', nativeBridge: true, drivers: []}).state, 'unavailable');
	assert.equal(
		assessAsioSupport({platform: 'win32', nativeBridge: true, drivers: [{id: '{A}', name: 'X'}]}).state,
		'available',
	);
	assert.match(panel, /\.listAsioDrivers\(\)/);
	assert.match(panel, /assessAsioSupport\(listed\)/);
	assert.match(panel, /support\.state === 'available' \? support\.drivers : \[\]/);
	assert.match(panel, /track\.kind === 'extra-stereo' && asioDrivers\.length > 0/);
	assert.match(panel, /<optgroup label="ASIO入力">/);
	assert.match(panel, /value=\{asioSourceOf\(d\.id\)/);
	// 保存は既存device規則（接続成功後のみset）を通る。
	assert.match(
		panel,
		/event\.target\.value\.startsWith\('device:'\)[\s\S]*?connectInputDevice\(track\.kind, nextSource\)\s*\.then\(\(\) => set\(\{inputSource: nextSource\}\)\)/,
	);
	// 保存済みASIO未検出表示は既存規則に合わせる。
	assert.match(panel, /!asioDrivers\.some\(\(d\) => asioSourceOf\(d\.id\) === track\.inputSource\)/);
	assert.match(panel, /保存済みASIOドライバ（未検出）/);
	assert.match(panel, /保存済みデバイス（未検出）/);
	// 固定入力exact回帰: ASIOは固定ストリップへ出さない。
	assert.doesNotMatch(panel, /track\.kind === 'fixed-mono' && asioDrivers/);
});
