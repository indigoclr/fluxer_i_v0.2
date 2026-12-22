import test from 'node:test';
import assert from 'node:assert';
import {readFileSync} from 'node:fs';

// AF1 (16未合格・高): studio2二重AudioContextとMaster OUT LiveKit未publishの閉鎖。
// 合格形: ミキサーは土台VoiceInputProcessorの単一入力AudioContext(48kHz lease)内で動き、
// Master OUTがそのprocessorのprocessedTrackとして既存の単一マイクpublish経路で送られる。
// 別AudioContext・別マイク捕捉・別publish(二重送信)は存在しない。
const eng = readFileSync('fluxer_app/src/features/voice/studio2/engine.ts', 'utf8');
const proc = readFileSync('fluxer_app/src/features/voice/utils/VoiceInputProcessor.ts', 'utf8');
const adapter = readFileSync(
	'fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppMediaExecutionAdapter.tsx',
	'utf8',
);
const publishOpts = readFileSync('fluxer_app/src/features/voice/utils/AudioPublishOptions.ts', 'utf8');
const panel = readFileSync('fluxer_app/src/features/voice/studio2/StudioPanel.tsx', 'utf8');

test('AF1-1 studio2は自前AudioContextを作らない(土台入力context leaseを共有)', () => {
	assert.doesNotMatch(eng, /new AudioContext/);
	assert.match(eng, /acquireVoiceInputContext/);
	assert.match(eng, /class StudioMixerGraph/);
});

test('AF1-2 Master OUTはVoiceInputProcessorのprocessedTrackとしてpublish経路に入る', () => {
	assert.match(proc, /StudioMixerGraph/);
	assert.match(proc, /registerLiveStudioMixer/);
	// 土台入力グラフ出力 -> 固定モノラル入力、Master OUT -> processor destination
	assert.match(proc, /graph\.output\.connect\(this\.mixer\.inputNode\('fixed-mono'\)\)/);
	assert.match(proc, /this\.mixer\.masterOut\.connect\(this\.destination\)/);
	// destinationは48kHzステレオMaster
	assert.match(proc, /this\.destination\.channelCount = 2/);
	// 既存の単一publish経路がそのまま送る(別publishを作らない)
	assert.match(adapter, /publishTrack\(track, this\.getMicrophonePublishOptions/);
	assert.doesNotMatch(eng, /publishTrack/);
});

test('AF1-3 ミキサー常時経由・有効無効なし・迂回なし(io 2026-12-21)', () => {
	assert.doesNotMatch(proc, /mixerBypassGain/);
	assert.doesNotMatch(eng, /isStudioMixerEnabled|setStudioMixerEnabled|mixerEnabled/);
	assert.match(proc, /this\.mixer\.masterOut\.connect\(this\.destination\)/);
});

test('AF1-4 Masterは常時ステレオでpublishする(有効切替タイミングでモノラル化しない)', () => {
	assert.match(publishOpts, /forceStereoMaster/);
	assert.match(adapter, /buildMicrophonePublishOptions\([\s\S]*?true,\s*\)/);
	assert.doesNotMatch(adapter, /profile\.stereoCapture,\s*isStudioMixerEnabled\(\)/);
});

test('AF1-5 パネルは通話中の実エンジン状態を表示し別捕捉しない', () => {
	assert.match(panel, /studioEngine\.acquirePreview\(tracksRef\.current\)/);
	assert.match(eng, /get running/);
});
