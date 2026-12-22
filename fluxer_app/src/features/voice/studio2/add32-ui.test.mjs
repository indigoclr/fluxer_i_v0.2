// io build32 NG (担当C UI):
// (1) PTTアイコンがマイク形。人差し指アイコンを作成し差し替える。
// (2) 音声共有中に出力選択を変えられない。原因: 共有出力selectが
//     enumerateDevicesのハッシュIDを出し、createSoundOnlyTracksが
//     outputDeviceIdを捨てて全出力捕捉していた（選択が無効）。共有中の
//     切替（mode=switch）も開始扱いで、稼働中ブリッジへの再構成が無い。
// (3) アプリ選択ボタンがIN select横にあり120pxストリップ内でselectを圧迫。
//     IN選択の上部へ全幅で配置する。
// (4) ミキサー追加入力に─（未選択）が無い。既定がアプリ音声で、未接続の
//     まま選択済みに見える。─を既定とし、選択で実際に切断する。
// (5) 追加入力の入力未接続警告バッジを除去する。
// 資料根拠（08成長付与、重要度高）: protools-uiux-2026-12-21.md /
// protools-integrated-2026-12-21.md「画面チェーン=実信号」「I/Oはセンド後・
// パン前」「No Insert/No Sendで除去」→ ─は表示だけでなく実切断し、出力
// 選択は実捕捉endpointまで届かせる。build31-ng-detail-2026-12-22.md
// 「分割可変はレイアウト占有を固定し被せない」→ アプリ選択行は全ストリップ
// で高さを予約しIN selectを圧迫しない。PTT/音声共有固有の08資料は無く、
// 原因はコード実測（outputDeviceId破棄・MicrophoneIcon使用）で特定。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', '..');
const panel = readFileSync(join(here, 'StudioPanel.tsx'), 'utf8');
const engine = readFileSync(join(here, 'engine.ts'), 'utf8');
const userArea = readFileSync(join(src, 'features/app/components/layout/UserArea.tsx'), 'utf8');
const sharePicker = readFileSync(join(src, 'features/voice/components/modals/ScreenSharePickerModal.tsx'), 'utf8');
const shareFlows = readFileSync(
	join(src, 'features/voice/engine/v2/VoiceEngineV2AppScreenShareLiveKitFlows.ts'),
	'utf8',
);

test('(1) PTTは自作の人差し指アイコンで、マイク形ではない', () => {
	assert.doesNotMatch(userArea, /MicrophoneIcon/, 'マイクアイコンは残らない');
	assert.match(userArea, /const PttFingerIcon/, '人差し指アイコンを作成');
	const icon = userArea.slice(userArea.indexOf('const PttFingerIcon'), userArea.indexOf('const PttFingerIcon') + 1600);
	assert.match(icon, /<svg/, 'SVGで描画');
	assert.match(icon, /<path/, '指のパスを持つ');
	assert.match(icon, /aria-hidden/, '装飾アイコン（ラベルはボタン側）');
	const pttAt = userArea.indexOf('app.user-area.ptt-button');
	assert.match(userArea.slice(pttAt, pttAt + 400), /<PttFingerIcon/, 'プロフィール横PTTに差し替え');
	const mobileAt = userArea.indexOf('mobile-studio-entries.ptt');
	assert.match(userArea.slice(mobileAt, mobileAt + 400), /<PttFingerIcon/, 'モバイルPTTも同じアイコン');
});

test('(2) 音声共有の出力選択が実捕捉へ届き、共有中にも変更できる', () => {
	// 共有出力の選択肢はネイティブ再生デバイス（WASAPI endpoint ID）。
	assert.match(sharePicker, /refreshWindowsPlaybackDeviceListing/, 'ネイティブ出力一覧を使う');
	const outputSelect = sharePicker.slice(
		sharePicker.indexOf('aria-label="共有出力"'),
		sharePicker.indexOf('aria-label="共有出力"') + 700,
	);
	assert.match(outputSelect, /playbackDevices/, 'endpoint IDを選択値にする');
	assert.doesNotMatch(outputSelect, /outputDevices\.filter/, 'ハッシュIDのenumerateDevices一覧ではない');
	// 選択した出力が捕捉へ渡る（捨てない）。
	const soundOnly = shareFlows.slice(shareFlows.indexOf('createSoundOnlyTracks'));
	assert.match(
		soundOnly.slice(0, 3800),
		/captureSystemAudioStream\(null, endpointId \? \[endpointId\] : undefined\)/,
		'outputDeviceIdをendpointとして捕捉へ渡す（旧ハッシュIDは全出力へフォールバック）',
	);
	// 共有中（switch）の出力変更は稼働中ブリッジを再構成し、不可なら
	// 新選択で再開始して必ず反映する。現在値も表示する。
	assert.match(sharePicker, /reconfigureWindowsDesktopAudioEndpoints/, '共有中はライブ再構成');
	assert.match(sharePicker, /getActiveWindowsDesktopAudioEndpoints/, '現在の共有出力を初期表示');
	assert.match(sharePicker, /mode === 'switch' \? '共有を変更' : '音声共有を開始'/, '共有中は変更ボタン');
	// ミキサー追加入力の出力デバイス選択も同じくendpointを捕捉へ渡す。
	assert.match(panel, /refreshWindowsPlaybackDeviceListing/, 'ミキサー出力一覧もネイティブ');
	const connect = engine.slice(engine.indexOf('async connectInputDevice'));
	assert.match(
		connect.slice(0, 3400),
		/captureSystemAudioStream\(null, endpointId \? \[endpointId\] : undefined\)/,
		'engine共有出力が選択endpointを渡す',
	);
});

test('(3) アプリ選択ボタンはIN選択の上部に全幅で置き、selectを圧迫しない', () => {
	const ioAt = panel.indexOf('.io`}>');
	const io = panel.slice(ioAt, ioAt + 4200);
	const buttonAt = io.indexOf('input.app-picker');
	const selectAt = io.indexOf('.input`}');
	assert.ok(buttonAt >= 0 && selectAt >= 0, 'ボタンとIN selectがI/O節にある');
	assert.ok(buttonAt < selectAt, 'アプリ選択ボタンがIN選択より上');
	assert.match(io.slice(Math.max(0, buttonAt - 700), buttonAt + 200), /width: '100%'/, '全幅ボタン');
	// IN行そのものにボタンは無く、selectが残り幅を全部使える。
	const inRow = io.slice(selectAt - 400, io.indexOf('.output`}'));
	assert.doesNotMatch(inRow, /アプリ選択/, 'IN行にボタンを同居させない');
});

test('(4) 追加入力に─（未選択）があり、既定で、選択すると切断される', () => {
	assert.match(panel, /'extra-stereo': \['─', 'アプリ音声（ステレオ）'\]/, 'IN選択肢に─');
	const defaults = panel.slice(panel.indexOf('const defaultTracks'), panel.indexOf('const INPUT_SOURCES'));
	assert.match(defaults, /id: 'extra-stereo',[\s\S]*?inputSource: '─'/, '追加入力の既定は未選択');
	assert.match(engine, /kind === 'extra-stereo' \? '─'/, 'engine既定も未選択');
	const connect = engine.slice(engine.indexOf('async connectInputDevice'));
	assert.match(
		connect.slice(0, 1200),
		/source === '─'[\s\S]*?stopInputStream\(trackId\)/,
		'─選択で実際の入力を切断する',
	);
});

test('(5) 追加入力の入力未接続警告は表示されない', () => {
	assert.doesNotMatch(panel, /input-unconnected/, '警告バッジなし');
	assert.doesNotMatch(panel, /入力未接続/, '警告文なし');
	assert.doesNotMatch(panel, /inputUnconnectedReason/, '警告用prop配線も除去');
	// ─（意図的な未選択）はエンジンでも警告理由を持たない。
	const state = engine.slice(engine.indexOf('inputSourceState(trackId'));
	assert.match(state.slice(0, 1400), /source === '─' \? null/, '未選択は警告ではない');
});
