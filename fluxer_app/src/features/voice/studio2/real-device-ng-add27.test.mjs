// 全部修正D（経路・共有・仮想チェック厳格化, 2026-12-22）:
// 1. 生マイク迂回削除: プロセッサ失敗/停止時は無音(mute)+エラー表示+再構築。
//    生マイクをpublishしたままにする経路・「bypassed」概念を残さない。
// 2. VADゲート+ソフトクリップをミキサー経路から除去（画面チェーン=実信号）。
//    VAD閾値設定UI除去。入力音量は単一所有（過渡の二重適用なし）。
//    ステレオマイクスイッチは固定モノ畳み(spec: 固定モノラル入力)と矛盾するため削除。
// 3. 範囲共有: リージョンキャプチャ未実装なら説明文を消し未実装を明示。
//    共有デバイス粒度選択をUIへ接続しdeviceIdを伝達する。
// 4. 通話参加展開とchat-reveal競合: effect順序に依らない単一遷移
//    （reveal effectは実行時にライブ状態を再確認する）。
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');

const adapter = read('fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppMediaExecutionAdapter.tsx');
const processor = read('fluxer_app/src/features/voice/utils/VoiceInputProcessor.ts');
const voiceTab = read('fluxer_app/src/features/user/components/modals/tabs/UserVoiceTab.tsx');
const videoTab = read('fluxer_app/src/features/user/components/modals/tabs/VoiceVideoTab.tsx');
const guildView = read('fluxer_app/src/features/channel/components/channel_view/GuildChannelView.tsx');
const dmView = read('fluxer_app/src/features/channel/components/channel_view/DMChannelView.tsx');

test('no raw-mic publish path remains in the adapter', () => {
	assert.doesNotMatch(adapter, /raw mic|unprocessed|without processing|bypassed/i);
	assert.match(adapter, /handleVoiceInputProcessorFailure/, 'single failure handler exists');
	const handler = adapter.slice(adapter.indexOf('handleVoiceInputProcessorFailure'));
	assert.match(handler.slice(0, 1600), /\.mute\(\)/, 'failure mutes (silence) before anything else');
	assert.match(handler.slice(0, 1600), /createToast/, 'failure shows an error to the user');
	assert.match(handler.slice(0, 1600), /beginVoiceInputRecovery/, 'failure rebuilds the processor');
});

test('publish keeps the mic muted when the processor is unavailable', () => {
	const publish = adapter.slice(adapter.indexOf('private async publishMicrophoneAudioTrack'));
	const body = publish.slice(0, publish.indexOf('shouldMuteMicrophonePublication'));
	assert.match(body, /readVoiceInputProcessor\(audioTrack\)/, 'processor presence is checked at publish');
	assert.match(body, /microphone stays muted until rebuilt/, 'unavailable processor stays muted, not raw publish');
	assert.match(body, /createToast/, 'unavailable processor shows an error');
	assert.match(body, /beginVoiceInputRecovery/, 'unavailable processor triggers rebuild');
});

test('mixer path has no VAD gate and no soft clip', () => {
	assert.doesNotMatch(processor, /createVoiceActivityGate|loadVoiceActivityGate|createVoiceSoftClipNode|softClip|gateNode/);
	assert.match(processor, /inputMix\.connect\(this\.volume\)/, 'chain is source -> inputMix -> volume -> fixed-mono');
	assert.match(processor, /this\.output = this\.volume/, 'graph output is the volume node itself');
});

test('input volume has a single owner with no double-apply transient', () => {
	assert.match(processor, /cancelScheduledValues/, 'ownership switch cancels the ramp (no transient double gain)');
	const init = processor.slice(processor.indexOf('async init'));
	assert.ok(
		init.indexOf('setMixerOwnsInputVolume(true)') < init.indexOf('setSourceNode'),
		'mixer ownership is fixed before the source is connected',
	);
});

test('VAD threshold UI and stereo microphone switch are removed', () => {
	assert.doesNotMatch(voiceTab, /vadThreshold|vadAutoSensitivity|Auto-set activity threshold|Activity threshold/);
	assert.doesNotMatch(voiceTab, /Stereo microphone|stereoMicrophone: value/);
	assert.doesNotMatch(adapter, /sendsStereoMicrophone/, 'capture/publish no longer branch on stereo mic (fixed-mono fold)');
});

test('region share is not advertised as implemented; device granularity reaches the share flow', () => {
	assert.doesNotMatch(videoTab, /範囲共有はリージョンキャプチャ方式/);
	assert.match(videoTab, /範囲共有は未実装/, 'region share is explicitly marked unimplemented');
	assert.match(videoTab, /enumerateDevices/, 'share UI enumerates devices for granularity selection');
	assert.match(videoTab, /audioDeviceId/, 'selected input deviceId is passed to the share flow');
	assert.match(videoTab, /outputDeviceId/, 'selected output deviceId is passed to the share flow');
});

test('chat-reveal collapse re-checks live state (effect-order independent)', () => {
	for (const [name, view] of [['guild', guildView], ['dm', dmView]]) {
		const revealEffect = view.slice(view.indexOf('if (!chatRevealRequested'));
		assert.match(
			revealEffect.slice(0, 400),
			/ChannelChatReveal\.isRequested\(/,
			`${name}: reveal effect must re-check live request state, not the stale closure`,
		);
	}
});
