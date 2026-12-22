// add42 子作業C (io build35 NG): Discord通話画面でユーザー毎音量調整不可、
// 通話画面UIがFluxerと乖離、「デフンとは何か」、追加入力内部はOBS
// ルーティング参考、ASIO対応要望。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {
	applyUserVolume,
	assessAsioSupport,
	asioSourceOf,
	clampUserVolumePercent,
	parseAsioSource,
	sanitizeAsioDrivers,
	sanitizeUserVolumes,
	selfSpeakerMuteButtonLabel,
	serverSpeakerMuteMenuLabel,
	speakerMuteBadgeLabel,
	userVolumeOf,
	userVolumePercentToGain,
} from './callUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, p), 'utf8');
const discordMode = read('DiscordMode.tsx');
const discordVoice = read('discordVoice.ts');
const engine = read('engine.ts');

test('ユーザー別音量: 0-200%クランプとFluxer同一ゲイン曲線', () => {
	assert.equal(clampUserVolumePercent(-5), 0);
	assert.equal(clampUserVolumePercent(250), 200);
	assert.equal(clampUserVolumePercent(Number.NaN), 100);
	assert.equal(userVolumePercentToGain(0), 0);
	assert.equal(userVolumePercentToGain(100), 1);
	assert.equal(userVolumePercentToGain(200), 4);
	// Quiet side matches VoiceVolumeUtils boosted curve exactly.
	assert.ok(Math.abs(userVolumePercentToGain(50) - 10 ** -0.6) < 1e-12);
	assert.ok(userVolumePercentToGain(150) > 1 && userVolumePercentToGain(150) < 4);
});

test('ユーザー別音量: 保存形は非既定値のみ、壊れた保存値を落とす', () => {
	assert.deepEqual(sanitizeUserVolumes(null), {});
	assert.deepEqual(sanitizeUserVolumes({a: 100, b: 50, c: 'x', d: Number.NaN, e: 999}), {b: 50, e: 200});
	assert.equal(userVolumeOf({b: 50}, 'b'), 50);
	assert.equal(userVolumeOf({}, 'nobody'), 100);
	assert.deepEqual(applyUserVolume({b: 50}, 'b', 100), {});
	assert.deepEqual(applyUserVolume({}, 'b', 0), {b: 0});
});

test('受信配線: ユーザー別GainNode経由でdestinationへ、直結なし、永続化あり', () => {
	assert.match(discordVoice, /source\.connect\(userGainNode\(ctx, userId\)\)/);
	assert.doesNotMatch(discordVoice, /source\.connect\(ctx\.destination\)/);
	assert.match(discordVoice, /node\.gain\.value = userVolumePercentToGain\(getDiscordUserVolume\(userId\)\)/);
	assert.match(discordVoice, /discordUserVolumes/);
	assert.match(discordVoice, /export function setDiscordUserVolume/);
	// Slider drag applies live with a ramp, not only on next frame.
	assert.match(discordVoice, /setTargetAtTime\(userVolumePercentToGain/);
});

test('通話画面: タイル毎スライダー＋ミュート、自分タイルには出さない、操作バー一列', () => {
	assert.match(discordMode, /data-flx="discord\.mode\.call-panel\.voice-member\.volume-slider"/);
	assert.match(discordMode, /onChange=\{\(e\) => setDiscordUserVolume\(vm\.userId, Number\(e\.target\.value\)\)\}/);
	assert.match(discordMode, /\{!isSelf && \(/);
	assert.match(discordMode, /data-flx="discord\.mode\.call-panel\.voice-controls"/);
	assert.match(discordMode, /justifyContent: 'center'/);
	// Existing control identities survive the restructure (OK回帰禁止).
	for (const id of ['self-mute', 'self-deafen', 'leave-voice', 'screen-share', 'audio-share', 'stop-share', 'back-to-chat', 'share-status', 'voice-members', 'member']) {
		assert.ok(discordMode.includes(`discord.mode.call-panel.${id}`), id);
	}
});

test('デフン表記: 平易なスピーカーミュート＋説明へ全置換', () => {
	assert.equal(selfSpeakerMuteButtonLabel(false), 'スピーカーミュート');
	assert.equal(selfSpeakerMuteButtonLabel(true), 'スピーカーミュート解除');
	assert.equal(speakerMuteBadgeLabel({deaf: true, selfDeaf: true}), '（サーバースピーカーミュート）');
	assert.equal(speakerMuteBadgeLabel({selfDeaf: true}), '（スピーカーミュート中）');
	assert.equal(speakerMuteBadgeLabel({}), '');
	assert.match(serverSpeakerMuteMenuLabel(false), /聞こえなくする/);
	// No bare デフン label remains on the Discord mode surface; the only
	// mention is the explanation equating it with Discord's deafen.
	assert.doesNotMatch(discordMode, /デフン/);
	assert.match(discordMode, /title=\{SPEAKER_MUTE_EXPLANATION\}/);
});

test('追加入力内部ルーティング: ソース→トラック単一チェーン→Master→Master OUT (OBS方式と同型)', () => {
	// One owner per track: switching source replaces, never stacks.
	assert.match(engine, /private attachInputStream[\s\S]{0,1600}this\.stopInputStream\(trackId\);/);
	assert.match(engine, /source\.connect\(live\.graph\.inputNode\(trackId\)\)/);
	// Track chain in visible order: input -> preamp -> inserts -> fader
	// -> pan -> mute -> Master input; Master -> Master OUT. No second
	// summing path for the extra track.
	assert.match(engine, /n\.input\.connect\(n\.preamp\)\.connect\(n\.insertIn\)/);
	assert.match(engine, /n\.insertOut\.connect\(n\.fader\)\.connect\(n\.splitter\)/);
	assert.match(engine, /if \(cfg\.kind !== 'master'\) \{ n\.muteGain\.connect\(master\.input\)/);
	assert.match(engine, /master\.muteGain\.connect\(this\.masterOut\)/);
	// Extra input sources all funnel into the same attach point.
	assert.match(engine, /this\.attachInputStream\('extra-stereo', stream, 'app-audio'\)/);
	assert.match(engine, /const trackId = kind === 'fixed-mono' \? 'fixed-mono' : 'extra-stereo';/);
});

test('ASIO土台: ソース文字列codecとドライバ一覧の無害化', () => {
	assert.equal(asioSourceOf('{CLSID-1}'), 'device:asio:{CLSID-1}');
	assert.equal(parseAsioSource('device:asio:{CLSID-1}'), '{CLSID-1}');
	assert.equal(parseAsioSource('device:audioinput:x'), null);
	assert.equal(parseAsioSource('device:asio:'), null);
	assert.deepEqual(
		sanitizeAsioDrivers([{id: 'a', name: 'RME'}, {id: 'a', name: 'dup'}, {id: '', name: 'x'}, {id: 'b'}, 'junk', null]),
		[{id: 'a', name: 'RME'}, {id: 'b', name: 'b'}],
	);
	assert.deepEqual(sanitizeAsioDrivers('nope'), []);
});

test('ASIO判定: ネイティブブリッジなしではavailableにしない（見せかけ禁止）', () => {
	assert.equal(assessAsioSupport({platform: 'linux', nativeBridge: true, drivers: [{id: 'a'}]}).state, 'unsupported');
	const noBridge = assessAsioSupport({platform: 'win32', nativeBridge: false, drivers: [{id: 'a', name: 'RME'}]});
	assert.equal(noBridge.state, 'unavailable');
	assert.match(noBridge.reason, /WASAPI/);
	assert.deepEqual(noBridge.drivers, []);
	const noDrivers = assessAsioSupport({platform: 'win32', nativeBridge: true, drivers: []});
	assert.equal(noDrivers.state, 'unavailable');
	const ok = assessAsioSupport({platform: 'win32', nativeBridge: true, drivers: [{id: 'a', name: 'RME'}]});
	assert.equal(ok.state, 'available');
	assert.equal(ok.reason, null);
});
