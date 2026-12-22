// io build31 NG (担当C): PTTアイコンがミュートのまま / 音声共有プルダウン白背景 /
// アプリ選択が他項目選択後でないと不可 / 入力デバイス重複 / 上部システム情報・
// PTT状況不要 / ミキサー分割可変 / ミキサー表示ボタンがない。
// 原因: (1) PTT有効時にミュート/スピーカー消音と同じ danger の .active を付けていた。
// (2) 音声共有 select にスタイル自体が無く、ミキサー select も colorScheme 未指定で
//     ネイティブ一覧が白背景＋白文字。(3) 既定値がアプリ音声のため同じ項目を選んでも
//     onChange が発火せず選択画面が開かない。(4) enumerateDevices の default/
//     communications 擬似デバイス（実デバイスの別名）を素通ししていた。
// (5) ステータスバー一式が残存。(6) fixed オーバーレイが画面に被さっていた。
// (7) ミキサー入口がラベル無しアイコンのみでプロフィール行に埋没していた。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', '..');
const panel = readFileSync(join(here, 'StudioPanel.tsx'), 'utf8');
const sheet = readFileSync(join(here, 'sheetCore.mjs'), 'utf8');
const userArea = readFileSync(join(src, 'features/app/components/layout/UserArea.tsx'), 'utf8');
const sharePicker = readFileSync(
	join(src, 'features/voice/components/modals/ScreenSharePickerModal.tsx'),
	'utf8',
);

test('(1) PTTボタンはミュート色(danger .active)を使わず有効状態が文字と色で分かる', () => {
	const pttButton = userArea.slice(userArea.indexOf('app.user-area.ptt-button') - 900, userArea.indexOf('app.user-area.ptt-button') + 500);
	assert.doesNotMatch(pttButton, /pttEnabled && styles\.active/, 'danger色の.activeをPTTに付けない');
	assert.match(pttButton, /PTT/, 'PTTと文字で表示される');
	assert.match(userArea, /data-ptt-enabled=\{pttEnabled\}/);
});

test('(2) 音声共有プルダウンとミキサーselectがダーク背景・colorScheme dark', () => {
	for (const label of ['共有入力', '共有出力', 'アプリ音声']) {
		const at = sharePicker.indexOf(`aria-label="${label}"`);
		assert.ok(at >= 0, label);
		assert.match(sharePicker.slice(at - 200, at + 200), /style=\{soundSelectStyle\}/, `${label}にダークスタイル`);
	}
	assert.match(sharePicker, /const soundSelectStyle[^;]*colorScheme: 'dark'/s);
	assert.match(sharePicker, /const soundSelectStyle[^;]*background: '#111214'/s);
	assert.match(panel, /const selectStyle[^}]*colorScheme: 'dark'/s, 'ミキサーselect一覧もダーク');
});

test('(3) アプリ音声は現在値でも常設ボタンから選択画面を開ける', () => {
	assert.match(panel, /input\.app-picker/, '追加入力IN横にアプリ選択ボタン');
	const at = panel.indexOf('input.app-picker');
	const around = panel.slice(at - 900, at + 200);
	assert.match(around, /onRequestAppAudio/, 'ボタンが選択画面を開く');
	assert.match(around, /アプリ選択/, '文字ラベル付き');
});

test('(4) 入力デバイス重複: default/communications別名と同一deviceIdを除去', async () => {
	const {dedupeAudioDevices} = await import('./sheetCore.mjs');
	const devices = [
		{kind: 'audioinput', deviceId: 'default', label: 'Default - Mic A', groupId: 'g1'},
		{kind: 'audioinput', deviceId: 'communications', label: 'Communications - Mic A', groupId: 'g1'},
		{kind: 'audioinput', deviceId: 'mic-a', label: 'Mic A', groupId: 'g1'},
		{kind: 'audioinput', deviceId: 'mic-a', label: 'Mic A', groupId: 'g1'},
		{kind: 'audioinput', deviceId: 'mic-b', label: 'Mic A', groupId: 'g2'},
		{kind: 'audiooutput', deviceId: 'default', label: 'Default - Spk', groupId: 'g3'},
		{kind: 'audiooutput', deviceId: 'spk', label: 'Spk', groupId: 'g3'},
	];
	assert.deepEqual(
		dedupeAudioDevices(devices).map((d) => d.deviceId),
		['mic-a', 'mic-b', 'spk'],
		'別名と重複だけ除去し同名の別実デバイスは残す',
	);
	// 実デバイスが無い場合は既定だけ残す（選択肢ゼロにしない）
	assert.deepEqual(
		dedupeAudioDevices([{kind: 'audioinput', deviceId: 'default', label: 'Default', groupId: ''}]).map((d) => d.deviceId),
		['default'],
	);
	assert.match(panel, /dedupeAudioDevices\(devices\)/, 'enumerate結果に適用');
});

test('(5) 上部システム情報・PTT状況は本体・配線ごと削除', () => {
	for (const gone of ['PttIndicator', 'ptt-indicator', 'panel.status', 'engine-state', 'playback-output', 'panel.save-state', 'panel.warnings', 'sample-rate-warning']) {
		assert.doesNotMatch(panel, new RegExp(gone.replace('.', '\\.')), `${gone} が残っていない`);
	}
	assert.doesNotMatch(sheet, /derivePttState/, 'PTT状況の純ロジックも削除');
});

test('(6) ミキサーは被さるオーバーレイでなくアプリと分割（比率ドラッグ・保存維持）', async () => {
	const {splitLayoutHeights} = await import('./sheetCore.mjs');
	assert.deepEqual(splitLayoutHeights(0.7, 1000, 32), {appHeight: 300, mixerHeight: 700});
	assert.deepEqual(splitLayoutHeights(0.97, 1000, 32), {appHeight: 32, mixerHeight: 968}, 'タイトルバー分はアプリ側に残す');
	const {appHeight, mixerHeight} = splitLayoutHeights(0.25, 800, 32);
	assert.equal(appHeight + mixerHeight, 800, '分割の合計は画面高');
	const overlay = panel.slice(panel.indexOf('StudioMixerOverlay'));
	assert.match(overlay, /app\.app\.app-wrapper\.app-container/, 'アプリ本体の高さを縮めて分割する');
	assert.match(overlay, /style\.height = ''/, '閉じたらアプリ高さを復元');
	assert.doesNotMatch(overlay, /linear-gradient\(to top, rgba\(0,0,0,0\.45\)/, '被さる暗幕グラデーション削除');
	assert.match(overlay, /mixerSheetRatio/, '比率保存は維持');
	assert.match(overlay, /onPointerDown/, 'ドラッグ可変は維持');
});

test('(7) ミキサー入口はプロフィール横controlsContainer内のアイコン (add41 Bで上段横長を撤去)', () => {
	const controlsAt = userArea.indexOf('controlsContainer');
	const mixerAt = userArea.indexOf('studio-mixer-button');
	const rowAt = userArea.indexOf('discord-mode-row');
	const profileAt = userArea.indexOf('userAreaContainer');
	assert.ok(controlsAt > profileAt && mixerAt > controlsAt, 'プロフィール横アイコン欄にミキサー');
	assert.ok(!(mixerAt > rowAt && mixerAt < profileAt), '上段横長入口行にミキサーを残さない');
	const around = userArea.slice(mixerAt - 900, mixerAt + 300);
	assert.match(around, /aria-label="ミキサー"/, 'ミキサーアイコン (build34 io指示)');
	assert.doesNotMatch(userArea, /SlidersHorizontalIcon/, '埋没するアイコンのみの入口は撤去');
});
