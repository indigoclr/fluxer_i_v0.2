// SPDX-License-Identifier: AGPL-3.0-or-later
// 音声選択カスタムのみ＋ノイズ抑制/エコーキャンセル/自動音量調整の本体除去証明。
// 設定だけ消して本体を残す形を禁止し、既知信号が画面チェーン順で無変化に通ることを示す。
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {join, relative} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import * as C from './core.mjs';

const appRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const srcRoot = join(appRoot, 'src');
const self = 'custom-audio-only.test.mjs';

function walk(dir, out = []) {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else out.push(p);
	}
	return out;
}

test('ノイズ抑制の本体ディレクトリが存在しない', () => {
	assert.equal(existsSync(join(srcRoot, 'features/voice/utils/noise_suppression')), false);
});

test('ノイズ抑制・エコーキャンセル・自動音量調整の残存検索が0件', () => {
	const files = walk(srcRoot).filter(
		(p) => /\.(ts|tsx|js|mjs)$/.test(p) && !p.includes('/i18n/locales/') && !p.endsWith(self),
	);
	const pattern =
		/noiseSuppression|NoiseSuppression|echoCancellation|EchoCancellation|autoGainControl|AutoGainControl|DeepFilter|deepFilter|rnnoise|RNNoise/;
	// 制約キーに false を明示する行だけは「ブラウザ側処理も入れない」証明として許容する
	const hits = files.filter((p) =>
		readFileSync(p, 'utf8')
			.split('\n')
			.some((line) => pattern.test(line) && !/(echoCancellation|noiseSuppression|autoGainControl)(: false|\) === false)/.test(line)),
	);
	assert.deepEqual(
		hits.map((p) => relative(appRoot, p)),
		[],
	);
});

test('音声選択はカスタムのみで voice/studio 選択肢が残っていない', () => {
	const files = walk(srcRoot).filter(
		(p) => /\.(ts|tsx)$/.test(p) && !p.includes('/i18n/locales/'),
	);
	const hits = files.filter((p) =>
		/VoiceProcessingMode|voiceProcessingMode|setActiveInputVoiceProcessingMode/.test(readFileSync(p, 'utf8')),
	);
	assert.deepEqual(
		hits.map((p) => relative(appRoot, p)),
		[],
	);
});

test('捕捉制約は3処理とも常時false（ブラウザ側処理も入らない）', () => {
	const profile = readFileSync(join(srcRoot, 'features/voice/utils/VoiceProcessingProfile.ts'), 'utf8');
	assert.match(profile, /echoCancellation: false/);
	assert.match(profile, /noiseSuppression: false/);
	assert.match(profile, /autoGainControl: false/);
});

test('既知信号: 画面チェーン順でピーク・波形が無変化（除去による回路影響なし）', () => {
	// 既知信号 1kHz相当の離散サンプル列（ピーク0.8）
	const known = [0, 0.4, 0.8, 0.4, 0, -0.4, -0.8, -0.4];
	// 固定モノラル入口→入力プリアンプ100%→インサート無し→フェーダー0dB→パン中央→出力プリアンプ100%
	for (const sample of known) {
		const chain = C.processTrackFrame({
			kind: 'fixed-mono',
			frame: {l: sample, r: 0},
			inputPreampPercent: 100,
			faderDb: 0,
			pan: 0,
			outputPreampPercent: 100,
		});
		assert.equal(chain.output.l, sample);
		assert.equal(chain.output.r, sample);
	}
	assert.deepEqual(C.TRACK_CHAIN_ORDER, [
		'input-preamp',
		'inserts',
		'safety-valve-tap',
		'fader',
		'pan',
		'output-preamp',
		'mute',
	]);
	// 入力グラフ側も抑制スロットを挟まず source→inputMix→gate→volume の順であること
	const processor = readFileSync(join(srcRoot, 'features/voice/utils/VoiceInputProcessor.ts'), 'utf8');
	assert.match(processor, /this\.inputMix\.connect\(this\.gate\)/);
	assert.match(processor, /this\.gate\.connect\(this\.volume\)/);
});
