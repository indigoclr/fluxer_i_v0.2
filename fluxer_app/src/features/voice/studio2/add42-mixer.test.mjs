// io build35 NG bundle B (ミキサー・入力・VST):
// (1) Fluxer固定入力デバイスが反映されない/入力源未証明、ミキサー入力
//     変更とFluxer設定オーディオ選択が連動しない。根: 通話中はprocessor
//     所有捕捉なのにミキサー変更が別捕捉を作って即停止し、既定マイク捕捉は
//     VoiceSettings deviceId制約なし、保存プロファイルに第二の入力源。
//     → VoiceSettings inputDeviceId単一所有 (inputVolume前例)。
// (2) VST3 instantiateArgs.componentState NullでRust String変換失敗。
//     根: napi Option<String>はpresent nullをString変換して失敗。
//     状態なし挿入は全てホスト接続エラー化し、エディタも開けないため
//     認可確認不能 (認可状態は不明のまま分離、断定しない)。
// (3) プロフィール横ミキサー/PTT配置入替。
// (4) アプリ選択をインサート最下部→センド最下部へ。
// (5) 各トラック3px余白。
// (6) 数字桁UI追従ガタつき (固定幅/tabular-nums)。
// (7) 内蔵プラグインパラメータをノブ式へ、パラメータ名英語。
// (8) ミキサーボタン開くが閉じない (トグル修正)。
// OK回帰禁止: 標準プラグインDSP/保存 (param id不変)、PTTアイコン、
// 追加入力none表示、トークン (本束は触らない)。
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const panel = readFileSync(join(here, 'StudioPanel.tsx'), 'utf8');
const engine = readFileSync(join(here, 'engine.ts'), 'utf8');
const userArea = readFileSync(
	join(root, 'fluxer_app/src/features/app/components/layout/UserArea.tsx'),
	'utf8',
);
const vstScan = readFileSync(join(root, 'fluxer_desktop/src/main/Vst3Scan.ts'), 'utf8');
const hostLib = readFileSync(
	join(root, 'fluxer_desktop/native/vst3-host/src/lib.rs'),
	'utf8',
);
const preload = readFileSync(join(root, 'fluxer_desktop/src/preload/index.ts'), 'utf8');
const types = readFileSync(join(root, 'fluxer_desktop/src/common/Types.ts'), 'utf8');
const electronDts = readFileSync(join(root, 'fluxer_app/src/types/electron.d.ts'), 'utf8');

test('(1) 固定入力デバイスはVoiceSettings inputDeviceId単一所有', async () => {
	const {fixedMonoSourceForDeviceId, deviceIdForFixedMonoSource} = await import('./sheetCore.mjs');
	assert.equal(fixedMonoSourceForDeviceId('default'), 'マイク（モノラル）');
	assert.equal(fixedMonoSourceForDeviceId('communications'), 'マイク（モノラル）');
	assert.equal(fixedMonoSourceForDeviceId(''), 'マイク（モノラル）');
	assert.equal(fixedMonoSourceForDeviceId('mic-1'), 'device:audioinput:mic-1');
	assert.equal(deviceIdForFixedMonoSource('マイク（モノラル）'), 'default');
	assert.equal(deviceIdForFixedMonoSource('device:audioinput:mic-1'), 'mic-1');
	assert.equal(deviceIdForFixedMonoSource('device:audiooutput:x'), null);
	assert.equal(deviceIdForFixedMonoSource('─'), null);
	// Mixer writes the same setting the Fluxer audio settings use.
	assert.match(panel, /VoiceSettingsCommands\.update\(\{inputDeviceId: deviceId\}\)/);
	assert.match(panel, /fixedMonoSourceForDeviceId\(VoiceSettings\.getInputDeviceId\(\)\)/);
	// Engine preview capture follows the owner and honours it exactly.
	assert.match(engine, /fixedMicConstraints\(\)/);
	assert.match(engine, /deviceId: \{exact: deviceId\}/);
	// No constraint-less fixed capture and no silent fallback to the
	// Windows default (io: SPDIF/ADAT選択で既定を捕捉していた).
	assert.equal(engine.split('channelCount: 1, sampleRate: 48000, echoCancellation: false, noiseSuppression: false, autoGainControl: false}').length - 1, 0);
	assert.match(engine, /既定フォールバックなし/);
	// Captured actual device is named in the debug log and verified
	// against the requested exact deviceId; mismatch is rejected.
	assert.match(engine, /固定入力捕捉実デバイス: label=\$\{label\} deviceId=/);
	assert.match(engine, /getSettings\?\.\(\)\.deviceId/);
	assert.match(engine, /固定入力デバイス不一致/);
	// Publish path resolves the same owner device, never inputDevices[0].
	const adapter = readFileSync(join(root, 'fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppMediaExecutionAdapter.tsx'), 'utf8');
	const sync = readFileSync(join(root, 'fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppAudioSettingsSync.ts'), 'utf8');
	assert.doesNotMatch(adapter, /return inputDevices\[0\]\.deviceId/);
	assert.doesNotMatch(sync, /inputDevices\[0\]/);
	// Publish: no second capture that is created and immediately stopped.
	const connect = engine.slice(engine.indexOf('async connectInputDevice'));
	assert.match(connect.slice(0, 1600), /kind === 'fixed-mono' && live\?\.mode === 'publish'[\s\S]*?return;/);
	// No second stored copy in the profile; saved value is not read back.
	assert.match(engine, /fallback\.kind !== 'fixed-mono'/, '保存inputSourceを読まない');
	const pure = engine.match(/\/\/ \[mic-preamp-pure:start\][\s\S]*?\/\/ \[mic-preamp-pure:end\]/)?.[0];
	assert.ok(pure, '[mic-preamp-pure] block');
	const purePath = join(mkdtempSync(join(tmpdir(), 'studio2-add42-')), 'pure.mts');
	writeFileSync(purePath, pure);
	const {stripMicPreampForSave} = await import(pathToFileURL(purePath).href);
	{
		const saved = stripMicPreampForSave([
			{id: 'fixed-mono', inputPreampPercent: 180, inputSource: 'device:audioinput:mic-1'},
			{id: 'extra-stereo', inputPreampPercent: 150, inputSource: '─'},
		]);
		assert.ok(!('inputSource' in saved[0]), '固定入力源は保存しない');
		assert.equal(saved[1].inputSource, '─', '追加入力none表示は維持 (OK回帰禁止)');
	}
	// Input source proof comes from the owner setting.
	const state = engine.slice(engine.indexOf('inputSourceState(trackId'));
	assert.match(state.slice(0, 700), /fixedMonoSourceForDeviceId\(VoiceSettings\.getInputDeviceId\(\)\)/);
});

test('(2) VST3状態なし挿入がNull変換で死なない (全層)', () => {
	// Renderer omits absent state; IPC boundary normalizes null away.
	assert.match(engine, /componentState: slot\.vstState\?\.componentState \?\? undefined/);
	assert.doesNotMatch(engine, /componentState: slot\.vstState\?\.componentState \?\? null/);
	assert.match(vstScan, /typeof args\.componentState === 'string' && args\.componentState/, 'add43: main境界でnull正規化 (省略フィールド化)');
	assert.doesNotMatch(vstScan, /componentState: args\.componentState \?\? null/);
	// Native host accepts missing/undefined/null/string alike.
	assert.match(hostLib, /pub component_state: Option<Either<String, Null>>/);
	assert.match(hostLib, /pub controller_state: Option<Either<String, Null>>/);
	assert.match(hostLib, /if let Some\(Either::A\(state\)\) = &args\.component_state/);
	// Instantiate arg types no longer invite null (getState return keeps it).
	for (const [name, text] of [['preload', preload], ['Types', types], ['electron.d.ts', electronDts]]) {
		assert.doesNotMatch(text, /componentState\?: string \| null/, name);
	}
	for (const [name, text] of [['Types', types], ['electron.d.ts', electronDts]]) {
		assert.match(text, /componentState: string \| null/, `${name}: getState戻りは維持`);
	}
});

test('(3) プロフィール横はPTT→ミキサーの順 (入替済み)', () => {
	const pttAt = userArea.indexOf('app.user-area.ptt-button');
	const mixerAt = userArea.indexOf('studio-mixer-button');
	assert.ok(pttAt > 0 && mixerAt > pttAt, 'PTTが先、ミキサーが後');
	const mobilePtt = userArea.indexOf('mobile-studio-entries.ptt');
	const mobileMixer = userArea.indexOf('mobile-studio-entries.mixer');
	assert.ok(mobilePtt > 0 && mobileMixer > mobilePtt, 'モバイルも同順');
	// PTT finger icon stays (OK回帰禁止).
	assert.match(userArea.slice(pttAt, pttAt + 400), /<PttFingerIcon/);
});

test('(4) アプリ選択はセンド最下部 (インサート節に残らない)', () => {
	const insertsAt = panel.indexOf('.inserts`}');
	const sendsAt = panel.indexOf('.sends`}');
	const ioAt = panel.indexOf('.io`}');
	const buttonAt = panel.indexOf('input.app-picker');
	assert.ok(buttonAt > sendsAt && buttonAt < ioAt, 'センド節内');
	assert.ok(!(buttonAt > insertsAt && buttonAt < sendsAt), 'インサート節に残らない');
	assert.match(panel.slice(Math.max(0, buttonAt - 700), buttonAt + 200), /marginTop:'auto'/, 'センド最下部へ固定');
	assert.match(panel.slice(Math.max(0, buttonAt - 700), buttonAt + 200), /width:'100%'/, '全幅維持');
});

test('(5) 各トラック3px余白', () => {
	const strips = panel.slice(panel.indexOf('voice.studio2.panel.strips') - 700, panel.indexOf('voice.studio2.panel.strips'));
	assert.match(strips, /gap: 3/);
	assert.match(strips, /padding: 3/);
});

test('(6) 数字表示は固定幅+tabular-numsで桁追従しない', () => {
	assert.match(panel, /peak-value[\s\S]{0,0}/);
	const peak = panel.slice(panel.indexOf('.peak-value') - 320, panel.indexOf('.peak-value'));
	assert.match(peak, /width: 32/);
	assert.match(peak, /tabular-nums/);
	assert.match(panel, /width: 52, textAlign: 'right', whiteSpace: 'nowrap'\}\}>\{formatDb\(slot\.levelDb\)\}/, 'センドレベル固定幅');
	assert.match(panel, /master-latency/);
	const latency = panel.slice(panel.indexOf('master-latency') - 320, panel.indexOf('master-latency'));
	assert.match(latency, /width: 82/);
	const knob = panel.slice(panel.indexOf('const PluginKnob'), panel.indexOf('const pluginSectionStyle'));
	assert.match(knob, /width: 64, boxSizing: 'border-box'/, 'プラグイン数値固定幅');
	assert.match(panel, /width: 36, textAlign: 'right', fontVariantNumeric: 'tabular-nums'/, '比率%固定幅');
});

test('(7) 内蔵プラグインはノブ式・パラメータ名英語 (保存id不変)', () => {
	const knob = panel.slice(panel.indexOf('const PluginKnob'), panel.indexOf('const pluginSectionStyle'));
	assert.match(knob, /<Knob/, '回転ノブ');
	assert.doesNotMatch(knob, /type="range"/, '縦フェーダー廃止');
	assert.doesNotMatch(knob, /vertical-lr/);
	for (const label of ['Knee', 'Threshold', 'Ratio', 'Attack', 'Release', 'Ceiling', 'Range', 'Freq', 'Gain', 'Input Gain', 'Output Gain', 'Makeup']) {
		assert.match(panel, new RegExp(`'${label}'`), label);
	}
	assert.match(panel, />Polarity</);
	assert.match(panel, /fmtHz/, 'Hz表記維持');
	// Param ids are save keys: unchanged, so saved params/DSP keep working.
	for (const id of ['inputGain', 'threshold', 'knee', 'attack', 'release', 's1freq', 'ceiling', 'makeup']) {
		assert.match(panel, new RegExp(`id: '${id}'`), id);
	}
	const params = panel.slice(panel.indexOf('const PLUGIN_PARAMS'), panel.indexOf('const meterFraction'));
	assert.doesNotMatch(params, /label: '[^']*[ぁ-んァ-ヶ一-龠]/, 'パラメータ名に日本語を残さない');
});

test('(8) ミキサーボタンはトグル (Discordモードのみ閉じなかった: onOpenMixerが開く専用だった)', () => {
	assert.match(userArea, /setMixerOpen\(\(open\) => !open\)/, 'プロフィール横トグル');
	assert.doesNotMatch(userArea, /onOpenMixer=\{\(\) => setMixerOpen\(true\)\}/, 'Discord入口も開く専用にしない');
	assert.match(userArea, /onOpenMixer=\{\(\) => setMixerOpen\(\(open\) => !open\)\}/);
	// Sheet header carries the same toggle, reachable while the sheet
	// covers the opener (Discord user panel / moved profile row).
	assert.match(panel, /mixer-overlay\.toggle/);
	assert.match(panel, /aria-pressed=\{true\} title="ミキサーを閉じる" onClick=\{onClose\}/);
});
