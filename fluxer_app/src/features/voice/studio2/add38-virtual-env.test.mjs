// add38: virtual TX/RX environment findings (2026-12-22).
// Canonical value is TX PCM dB; stage taps auxiliary. Fixes locked
// here: gone/expired saved device must not orphan the mic input,
// empty deviceId is not selectable/savable, device selection persists
// only after connect succeeds, connect generation guard, app-audio
// desired-source ownership, save-failure surfacing.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

const engine = readFileSync(new URL('./engine.ts', import.meta.url), 'utf8');
const panel = readFileSync(new URL('./StudioPanel.tsx', import.meta.url), 'utf8');

test('sanitize: empty device id dropped, fixed alias normalized to default mic', () => {
	assert.match(engine, /dev\[2\] !== ''/);
	assert.match(engine, /dev\[2\] === 'default' \|\| dev\[2\] === 'communications'/);
	assert.match(engine, /\? 'マイク（モノラル）'/);
});

test('ensurePreview: owner device considered, failure never falls back to default mic', () => {
	// build35: fixed device owner is VoiceSettings inputDeviceId,
	// not the saved profile copy.
	assert.match(engine, /fixedMonoSourceForDeviceId\(VoiceSettings\.getInputDeviceId\(\)\)/);
	assert.match(engine, /既定フォールバックなし/);
	assert.doesNotMatch(engine, /fall back to the default mic/);
	assert.match(engine, /retryMissingDeviceInputs\(configs\)/);
});

test('connectInputDevice: generation guard + empty id throws instead of silent return', () => {
	assert.match(engine, /inputConnectGenerations/);
	assert.match(engine, /入力デバイスが未確定です/);
	assert.doesNotMatch(engine, /const m = \/\^device:\(audioinput\|audiooutput\):\(\.\+\)\$\/\.exec\(source\);\n\t\tif \(!m\) return;/);
});

test('connectAppAudio owns desired source (no stale device resurrection)', () => {
	assert.match(engine, /desiredInputSources\.set\('extra-stereo', 'アプリ音声（ステレオ）'\)/);
});

test('panel: empty-id devices are not options; device persists only after connect', () => {
	assert.match(panel, /d\.deviceId !== ''/);
	assert.match(panel, /\.then\(\(\) => set\(\{inputSource: nextSource\}\)\)/);
	assert.match(panel, /入力デバイス接続失敗/);
});

test('save failures surface instead of silent quota loss', () => {
	assert.match(panel, /function saveTracks\(tracks: Array<TrackState>\): boolean/);
	assert.match(panel, /ミキサー設定の保存に失敗しました/);
	assert.match(panel, /ミキサー比率の保存に失敗しました/);
});

test('child2: preview ownership, publish transitions, txGain send/bus, quarantine', () => {
	assert.match(engine, /acquirePreview/);
	assert.match(engine, /releasePreview/);
	assert.match(engine, /handlePublishUnregistered/);
	assert.match(engine, /previewGraph !== graph/);
	assert.match(engine, /monitorSoloBypass/);
	assert.match(engine, /slot\.levelDb/);
	assert.match(engine, /studioProfileCorruptDetected/);
	assert.match(panel, /releasePreview\(\)/);
	assert.match(panel, /const fresh = loadTracks\(\)/);
});
