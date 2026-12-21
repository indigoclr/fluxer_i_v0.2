// 統合残件全部修正（2026-12-22）:
// 1. StudioPanel安全弁表示をengine APIへ実配線（購読・手動解除・初期状態）。
//    追加入力未接続（inputSourceState）と48k警告（sampleRateStatus）も表示配線。
//    プレビューmonitor既定OFF（回り込み防止）を維持しIボタンと連動。
// 2. engineにcancelAppAudioConnect/disconnectAppAudioを実装し、
//    ピッカーキャンセル・遅延完了の即切断（未接続化）を実配線。
// 3. VAD/ステレオマイク保存項目とゲートモジュール本体を除去（移行で剥離）。
//    MicTestソフトクリップ除去（再生先が既にマスター側で処理済みのため二重）。
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');

const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
const settings = read('fluxer_app/src/features/voice/state/VoiceSettings.ts');
const micGraph = read('fluxer_app/src/features/user/components/modals/tabs/hooks/MicTestAudioGraph.ts');

test('panel safety display is wired to the engine API, not a local shell', () => {
	assert.match(panel, /studioEngine\.subscribeSafetyValve\(setSafetyState\)/, 'subscribes to engine safety state');
	assert.match(panel, /useState\(\(\) => studioEngine\.safetyValveState\(\)\)/, 'initial state from engine');
	assert.match(panel, /onReleaseSafety=\{\(\) => studioEngine\.manualResetSafetyValve\(track\.id\)\}/, 'release is manual engine reset');
	assert.doesNotMatch(panel, /setSafetyTripped|display shell|no safety API yet/, 'no local display shell remains');
	// Facade subscription survives preview -> publish graph swaps.
	assert.match(engine, /private attachSafetyForwarding\(\)/, 'facade forwards across graph swaps');
	assert.match(engine, /handlePublishRegistered\(\): void \{\s*this\.attachSafetyForwarding\(\)/, 'publish registration re-attaches forwarding');
});

test('extra input unconnected and 48k warning are displayed from engine state', () => {
	assert.match(panel, /studioEngine\.inputSourceState\(track\.id\)/, 'reads engine connection state');
	assert.match(panel, /input-unconnected/, 'unconnected badge rendered');
	assert.match(panel, /studioEngine\.sampleRateStatus\(\)/, 'reads engine sample-rate status');
	assert.match(panel, /sample-rate-warning/, '48k warning rendered');
});

test('preview monitor defaults OFF and follows the I buttons', () => {
	assert.match(engine, /configs\.some\(\(c\) => c\.monitor === true\)/, 'any strip I button enables preview monitor');
	assert.match(engine, /masterOut\.disconnect\(this\.previewDestination\)/, 'last I off disconnects destination');
	const defaults = panel.slice(panel.indexOf('const defaultTracks'), panel.indexOf('const INPUT_SOURCES'));
	assert.equal((defaults.match(/monitor: false/g) ?? []).length, 4, 'all strips default monitor OFF');
	assert.doesNotMatch(defaults, /monitor: true/, 'no strip defaults monitor ON');
});

test('app-audio cancel/disconnect are real engine APIs with late-completion discard', () => {
	assert.match(engine, /cancelAppAudioConnect\(\): void \{\s*this\.appAudioConnectGeneration\+\+;/, 'cancel invalidates pending connect');
	assert.match(engine, /disconnectAppAudio\(\): void \{/, 'disconnect API exists');
	assert.match(engine, /origin === 'app-audio'/, 'disconnect only stops app-audio origin');
	const connect = engine.slice(engine.indexOf('async connectAppAudio'));
	assert.match(connect.slice(0, 1200), /generation !== this\.appAudioConnectGeneration[\s\S]*?t\.stop\(\)/, 'late completion stops tracks, never attaches');
	assert.match(panel, /studioEngine\.cancelAppAudioConnect\(\)/, 'picker cancel calls engine');
	assert.doesNotMatch(panel, /as unknown as \{disconnectAppAudio|as unknown as \{cancelAppAudioConnect/, 'no cast-to-optional API hacks remain');
});

test('removed audio-processing settings and gate module are gone, migration strips storage', () => {
	for (const name of ['vadThreshold', 'vadAutoSensitivity', 'stereoMicrophone', 'VoiceActivityGate']) {
		assert.doesNotMatch(settings, new RegExp(name), `VoiceSettings has no ${name}`);
	}
	assert.match(settings, /applyRemovedAudioProcessingSettingsMigration/, 'persisted keys stripped on load');
	assert.equal(existsSync(join(root, 'fluxer_app/src/features/voice/utils/VoiceActivityGate.ts')), false, 'gate module deleted');
	assert.equal(existsSync(join(root, 'fluxer_app/src/features/voice/utils/voiceGateProcessor.worklet.js')), false, 'gate worklet deleted');
	assert.doesNotMatch(micGraph, /softClip|SoftClip/, 'mic test has no soft clip');
	assert.match(micGraph, /outputGainNode\.connect\(playbackTarget\)/, 'mic test output connects directly');
});
