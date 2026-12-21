import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from './core.mjs';

test('全11経路・所有者は1機能1つで重複なし', () => {
  assert.equal(C.ROUTES.length, 11);
  assert.deepEqual(C.ROUTES.map(r => r.id), [
    'fluxer-send','fluxer-receive','discord-send','discord-receive','audio-share',
    'screen-share','camera','mixer-internal','plugin','settings','debug-log']);
  const owners = C.ROUTES.map(r => r.owner);
  assert.equal(new Set(owners).size, 11);
  for (const r of C.ROUTES) { assert.ok(r.owner); assert.ok(r.hops.length >= 2); }
});

test('48kHz・入力直後ダウンサンプルでピーク保持', () => {
  assert.equal(C.SAMPLE_RATE, 48000);
  const out = C.to48kHz([0, 0.5, 1, 0.5], 96000);
  assert.equal(out.length, 2);
  assert.equal(Math.max(...out.map(Math.abs)), 1);
  assert.deepEqual(C.to48kHz([0.1, -0.2], 48000), [0.1, -0.2]);
});

test('単一Master・単一タップ・同一フレーム参照を全消費者へ', () => {
  const core = C.createStudioCore();
  const frame = { l: [0.5], r: [0.5], sampleRate: 48000 };
  core.master.publish(frame);
  assert.strictEqual(core.master.tap('fluxer-send'), frame);
  assert.strictEqual(core.master.tap('discord-send'), frame);
  assert.strictEqual(core.master.tap('audio-share'), frame);
  assert.throws(() => core.createSecondMaster(), /single.*master/i);
});

test('固定モノラル: 片側入力・LR同レベル・Masterピーク=入力ピーク(-9dB不可)', () => {
  const out = C.fixedMonoToStereo({ l: 0.8, r: 0 });
  assert.equal(out.l, 0.8); assert.equal(out.r, 0.8);
  const chain = C.processTrackFrame({ kind: 'fixed-mono', frame: { l: 0.8, r: 0 },
    inputPreampPercent: 100, faderDb: 0, pan: 0, outputPreampPercent: 100 });
  assert.equal(chain.output.l, 0.8); assert.equal(chain.output.r, 0.8);
});

test('プリアンプ0-200%クランプと順序(入力入口/出力フェーダー後ミュート直前)', () => {
  assert.equal(C.clampPreampPercent(-5), 0);
  assert.equal(C.clampPreampPercent(250), 200);
  assert.deepEqual(C.TRACK_CHAIN_ORDER,
    ['input-preamp','inserts','safety-valve-tap','fader','pan','output-preamp','mute']);
  const muted = C.processTrackFrame({ kind: 'bus', frame: { l: 0.5, r: 0.5 },
    inputPreampPercent: 200, faderDb: 0, outputPreampPercent: 200, muted: true });
  assert.equal(muted.stages['output-preamp'].l, 2); // ミュート直前までは増幅済み
  assert.equal(muted.output.l, 0);
});

test('安全弁: 0dBFS未満不発火・3秒持続で発火・Master除外・手動解除のみ', () => {
  const v = new C.SafetyValve('fixed-mono');
  assert.equal(v.update({ peakDbfs: -0.001, atMs: 0 }).muted, false);
  assert.equal(v.update({ peakDbfs: -0.001, atMs: 10000 }).muted, false);
  assert.equal(v.update({ peakDbfs: 0, atMs: 20000 }).muted, false);
  assert.equal(v.update({ peakDbfs: 0, atMs: 22999 }).muted, false);
  assert.equal(v.update({ peakDbfs: 0, atMs: 23000 }).muted, true);
  // レベル低下・再起動(復元)では解除されない
  assert.equal(v.update({ peakDbfs: -60, atMs: 99999 }).muted, true);
  assert.equal(C.SafetyValve.restore(v.snapshot()).muted, true);
  v.manualReset(); assert.equal(v.muted, false);
  assert.throws(() => new C.SafetyValve('master'), /master/i);
  for (const k of ['fixed-mono','additional-stereo','bus']) assert.ok(new C.SafetyValve(k));
  // 途切れたら持続計時はリセット
  const w = new C.SafetyValve('bus');
  w.update({ peakDbfs: 1, atMs: 0 }); w.update({ peakDbfs: -1, atMs: 2000 });
  assert.equal(w.update({ peakDbfs: 1, atMs: 2000 }).muted, false);
  assert.equal(w.update({ peakDbfs: 1, atMs: 4999 }).muted, false);
});

test('iEQ 3セクション HP/ピーキング/LP のみ・シェルフ拒否', () => {
  const eq = C.createIEQ([{type:'highpass'},{type:'peaking'},{type:'lowpass'}]);
  assert.equal(eq.sections.length, 3);
  assert.throws(() => C.createIEQ([{type:'lowshelf'},{type:'peaking'},{type:'lowpass'}]), /shelf/i);
  assert.throws(() => C.createIEQ([{type:'peaking'}]), /3/);
});

test('iGATE レンジ-∞・GR表示-∞ / iCOMP ソフトニー最短1ms・余分機能なし', () => {
  const g = C.createIGate({ rangeDb: -Infinity });
  assert.equal(g.rangeDb, -Infinity);
  assert.equal(C.formatDb(-Infinity), '-∞');
  const comp = C.createIComp({ attackMs: 0.1, releaseMs: 0 });
  assert.equal(comp.knee, 'soft'); assert.equal(comp.attackMs, 1); assert.equal(comp.releaseMs, 1);
  assert.throws(() => C.createIComp({ parallelMix: 0.5 }), /parallel/i);
  assert.throws(() => C.createIComp({ sidechainHpfHz: 80 }), /sidechain/i);
});

test('iLIMIT ゲイン-∞〜+48dB・attack最短0.01ms・release最短1ms・ms表記', () => {
  assert.equal(C.createILimit({ gainDb: 99 }).gainDb, 48);
  assert.equal(C.createILimit({ gainDb: -Infinity }).gainDb, -Infinity);
  const lim = C.createILimit({ attackMs: 0, releaseMs: 0 });
  assert.equal(lim.attackMs, 0.01); assert.equal(lim.releaseMs, 1);
  assert.equal(lim.attackLabel, '0.01ms'); assert.equal(lim.releaseLabel, '1ms');
});

test('数値表示5桁', () => {
  assert.equal(C.formatNumber5(12345.6), '12346');
  assert.equal(C.formatNumber5(-12.3456), '-12.346');
  assert.equal(C.formatNumber5(0.000123456), '0.00012346');
  assert.equal(C.formatNumber5(-Infinity), '-∞');
  assert.equal(C.formatNumber5(0), '0');
});

test('VST3 WaveShell個別列挙・クラスID必須/重複拒否・レイテンシ合計', () => {
  const list = C.expandVst3Catalog([
    { name: 'WaveShell', isShell: true, subPlugins: [
      { name: 'A', classId: 'id-a', latencySamples: 480 },
      { name: 'B', classId: 'id-b', latencySamples: 240 }] },
    { name: 'Solo', classId: 'id-s', latencySamples: 0 }]);
  assert.deepEqual(list.map(p => p.classId), ['id-a','id-b','id-s']);
  assert.equal(list[0].shellName, 'WaveShell');
  assert.throws(() => C.expandVst3Catalog([{ name: 'X', latencySamples: 0 }]), /classId/);
  assert.throws(() => C.expandVst3Catalog([
    { name: 'X', classId: 'dup', latencySamples: 0 },
    { name: 'Y', classId: 'dup', latencySamples: 0 }]), /duplicate/i);
  const total = C.totalLatency(list);
  assert.equal(total.samples, 720); assert.equal(total.ms, 15);
});

test('Discord送信Master OUTのみ・受信は標準再生追随・表示名のみ', () => {
  assert.equal(C.assertDiscordSendSource('master-out'), 'master-out');
  assert.throws(() => C.assertDiscordSendSource('fixed-mono'), /master/i);
  const rx = new C.DiscordReceiver({ defaultDeviceId: 'spk1' });
  assert.equal(rx.outputDeviceId, 'spk1');
  rx.onDefaultDeviceChange('headset2');
  assert.equal(rx.outputDeviceId, 'headset2'); assert.equal(rx.followsDefaultDevice, true);
  assert.equal(C.displayNameOf({ id: '123', displayName: 'io' }), 'io');
  assert.notEqual(C.displayNameOf({ id: '123' }), '123');
});

test('共有音声のみ1レーン・リージョン正規化', () => {
  const lanes = new C.ShareAudioLane();
  lanes.claim('screen-share');
  assert.throws(() => lanes.claim('audio-share'), /1|one|lane/i);
  lanes.release('screen-share'); lanes.claim('audio-share');
  assert.deepEqual(C.normalizeRegion({ x: 100, y: 80, width: -40, height: -30 },
    { width: 1920, height: 1080 }), { x: 60, y: 50, width: 40, height: 30 });
  assert.deepEqual(C.normalizeRegion({ x: -10, y: 0, width: 9999, height: 10 },
    { width: 100, height: 100 }), { x: 0, y: 0, width: 100, height: 10 });
  assert.throws(() => C.normalizeRegion({ x: 0, y: 0, width: 0, height: 5 },
    { width: 100, height: 100 }), /region/i);
});

test('PTT右Ctrl・生成トーン押/離・ミュート表示なし', () => {
  const ptt = new C.PushToTalk();
  assert.equal(ptt.key, 'RightControl');
  const down = ptt.press(), up = ptt.release();
  assert.equal(down.tone.kind, 'generated-tone'); assert.equal(down.tone.file, null);
  assert.notEqual(down.tone.frequencyHz, up.tone.frequencyHz);
  assert.equal(down.muteIndicator, false); assert.equal(up.muteIndicator, false);
});

test('ショートカット既存削除・初期はPTTのみ', () => {
  const reg = C.createShortcutRegistry({ mute: 'KeyM', deafen: 'KeyD', ptt: 'KeyV' });
  assert.deepEqual(reg.bindings, { ptt: 'RightControl' });
  reg.assign('mute', 'KeyM');
  assert.equal(reg.bindings.mute, 'KeyM');
});

test('デバッグ入口一箇所・全てコピー・秘密二重遮断(書込時+コピー時)', () => {
  assert.equal(C.DEBUG_ENTRY_POINTS.length, 1);
  const log = C.createDebugLog();
  log.write('login', { user: 'io', token: 'abc123secret', note: 'Bearer xyz987' });
  const copied = log.copyAll();
  assert.ok(!copied.includes('abc123secret')); assert.ok(!copied.includes('xyz987'));
  assert.ok(copied.includes('io'));
  // 書込を迂回して混入してもコピー時に再遮断される(二重)
  log.entries.push({ event: 'raw', data: { password: 'hunter2pw' } });
  assert.ok(!log.copyAll().includes('hunter2pw'));
});

test('計数は可聴証明にしない・最初の不一致ホップ名指し', () => {
  const counted = C.evaluateAudibility({ hops: [
    { name: 'packet', count: 100, peak: 0.5 },
    { name: 'decode', count: 100, peak: 0.5 },
    { name: 'playback', count: 100, peak: 0 }] });
  assert.equal(counted.audibleProven, false);
  assert.equal(counted.firstMismatchHop, 'playback');
  const allPresent = C.evaluateAudibility({ hops: [
    { name: 'packet', count: 1, peak: 0.5 }, { name: 'playback', count: 1, peak: 0.5 }] });
  assert.equal(allPresent.audibleProven, false); // 計数だけでは証明にならない
  assert.equal(allPresent.firstMismatchHop, null);
});
