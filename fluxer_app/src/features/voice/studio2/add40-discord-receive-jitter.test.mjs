// Discord受信ブツブツ（常時）修正: renderer適応ジッタバッファ +
// main RTP seq並べ替え/重複除去/PLC/無音フレームのタイムライン保持。
// 旧: 各20msを now+0.02 へ配置（20ms超の到着ジッタで毎回無音の穴）、
// mainは到着順デコード・無音破棄・seq無視・損失補填なし。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJitterScheduler, JITTER_INITIAL_TARGET_S, JITTER_MAX_TARGET_S} from './discordJitterCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const dv = readFileSync(join(here, 'discordVoice.ts'), 'utf8');
const main = readFileSync(join(root, 'fluxer_desktop/src/main/DiscordVoice.ts'), 'utf8');
const F = 0.02;

test('jitter: 初回はクッション分だけ遅らせ、以降は到着ジッタに依らず連続配置', () => {
	const j = createJitterScheduler();
	const first = j.schedule(10, F);
	assert.equal(first.rebuffered, true);
	assert.ok(Math.abs(first.startS - (10 + JITTER_INITIAL_TARGET_S)) < 1e-9);
	// 55ms遅れ・5ms早着など20msを大きく超えるジッタでも穴が開かない
	let prevEnd = first.startS + F;
	const arrivals = [10.02, 10.075, 10.08, 10.13, 10.145, 10.21];
	for (const now of arrivals) {
		const d = j.schedule(now, F);
		assert.equal(d.rebuffered, false);
		assert.ok(Math.abs(d.startS - prevEnd) < 1e-9, `gap at ${now}: ${d.startS} vs ${prevEnd}`);
		prevEnd = d.startS + F / d.rate;
	}
	assert.equal(j.underruns, 0);
});

test('jitter: クッション枯渇時は再バッファし目標を広げる（上限あり）', () => {
	const j = createJitterScheduler();
	j.schedule(0, F);
	const before = j.targetS;
	const d = j.schedule(1, F); // 1秒途絶（長無音ではない範囲で枯渇）
	// 1s < LONG_SILENCE(2s) なので underrun 扱い
	assert.equal(d.rebuffered, true);
	assert.equal(j.underruns, 1);
	assert.ok(j.targetS > before);
	assert.ok(Math.abs(d.startS - (1 + j.targetS)) < 1e-9);
	for (let i = 0; i < 20; i++) j.schedule(2 + i * 1, F);
	assert.ok(j.targetS <= JITTER_MAX_TARGET_S);
});

test('jitter: 長い無音後の新発話はunderrunに数えず目標を初期へ戻す', () => {
	const j = createJitterScheduler();
	j.schedule(0, F);
	j.schedule(1, F); // underrunで目標拡大
	const grown = j.targetS;
	const d = j.schedule(10, F); // 9秒無音
	assert.equal(d.rebuffered, true);
	assert.equal(j.underruns, 1);
	assert.ok(j.targetS < grown && j.targetS >= JITTER_INITIAL_TARGET_S);
});

test('jitter: 過剰に先行したキューはresync、緩やかな先行はrateで吸収', () => {
	const j = createJitterScheduler();
	j.schedule(0, F);
	// バースト到着でキューが0.5s超先行 -> resync
	let d;
	for (let i = 0; i < 40; i++) d = j.schedule(0.01, F);
	assert.equal(d.resync, true);
	// 緩やかな先行（目標+0.1超）では rate>1 で遅延を削る
	const j2 = createJitterScheduler();
	j2.schedule(0, F);
	let d2;
	for (let i = 0; i < 12; i++) d2 = j2.schedule(0.01 + i * 0.001, F);
	assert.equal(d2.resync, false);
	assert.ok(d2.rate > 1 && d2.rate <= 1.03);
});

test('jitter: invalidate（自deaf）後は再バッファするが学習済み目標は保持', () => {
	const j = createJitterScheduler();
	j.schedule(0, F);
	j.schedule(1, F);
	const target = j.targetS;
	j.invalidate();
	const d = j.schedule(1.1, F);
	assert.equal(d.rebuffered, true);
	assert.equal(j.targetS, target);
});

test('renderer配線: 20ms固定配置が消えジッタスケジューラ経由・単一flight TX不変', () => {
	assert.ok(!dv.includes('now + 0.02'), '旧20ms配置が残っている');
	assert.ok(dv.includes('createJitterScheduler') && dv.includes('scheduler.schedule'));
	assert.ok(dv.includes('decision.resync') && dv.includes('playbackRate.value = decision.rate'));
	assert.ok(dv.includes('startAudioEndsPromise'), 'single-flight TX回帰');
	assert.ok(dv.includes('jitterSchedulers.clear()'), '停止時にクリア');
});

test('main配線: seq並べ替え→DAVE/Opus、無音保持、PLC、重複除去、後始末', () => {
	assert.ok(main.includes('class RtpReorderBuffer'));
	assert.ok(main.includes('buffer.push(rtp.seq, decrypted, Date.now())'));
	assert.ok(!main.includes('opus.equals(SILENCE_FRAME)) return'), '無音破棄が残っている');
	assert.ok(main.includes('buildPlcPcm') && main.includes('flushExpired'));
	assert.ok(main.includes('RTP_REORDER_WAIT_MS'));
	assert.ok(main.includes('resetReceiveUser'), 'ssrc変更/切断時のリセット');
	assert.ok(main.includes('this.receiveBuffers.clear()'), 'transport teardownでクリア');
	// 移動復旧・ssrc保持の既存OK回帰
	assert.ok(main.includes('Keep ssrc->user'));
});
