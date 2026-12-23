// SPDX-License-Identifier: AGPL-3.0-or-later
// add44 VST3エラー-2147467262継続（io build37実機）:
// 原因はTUIDバイト順。SDKのINLINE_UIDはWindowsでCOM_COMPATIBLE=1
// （COM GUIDメモリ配置: l1リトルエンディアン、l2は16bit半分ずつ
// リトルエンディアン、l3/l4ビッグエンディアン）、他OSでは全ワード
// ビッグエンディアン。ホストはWindowsでも全ワードBEを使っており、
// createInstance(IComponent)・queryInterface(Factory2/3等)・
// プラグイン側からのホストIID照合が全て不一致で
// kNoInterface (0x80004002 / -2147467262) になっていた。
// 列挙はIID不要（Factory2照合失敗でgetClassInfoへフォールバック）
// のためスキャンだけ通り、認可状態はこのエラーからは不明のまま。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const readRoot = (p) => readFileSync(join(root, p), 'utf8');
const vst3 = readRoot('fluxer_desktop/native/vst3-host/src/vst3.rs');
const lib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');

test('tuid() selects COM layout on Windows, flat elsewhere', () => {
	assert.match(vst3, /pub const fn tuid\(l1: u32, l2: u32, l3: u32, l4: u32\) -> Tuid \{\s*if cfg!\(windows\) \{\s*tuid_com\(l1, l2, l3, l4\)\s*\} else \{\s*tuid_flat\(l1, l2, l3, l4\)/);
	assert.match(vst3, /pub const fn tuid_com/);
	assert.match(vst3, /pub const fn tuid_flat/);
	// COM layout: l1 LE, l2 halves LE (high first), l3/l4 BE.
	assert.match(vst3, /let a = l1\.to_le_bytes\(\);/);
	assert.match(vst3, /let b = \(\(l2 >> 16\) as u16\)\.to_le_bytes\(\);/);
	assert.match(vst3, /let c = \(l2 as u16\)\.to_le_bytes\(\);/);
	assert.match(vst3, /let d = l3\.to_be_bytes\(\);/);
	assert.match(vst3, /let e = l4\.to_be_bytes\(\);/);
});

test('known GUID byte strings are pinned in Rust tests', () => {
	// FUnknown == COM IUnknown {00000000-0000-0000-C000-000000000046}
	assert.match(vst3, /tuid_com\(0x00000000, 0x00000000, 0xC0000000, 0x00000046\)/);
	// IComponent {E831FF31-F2D5-4301-928E-BBEE25697802} memory bytes
	assert.match(vst3, /0x31, 0xFF, 0x31, 0xE8, 0xD5, 0xF2, 0x01, 0x43/);
	assert.match(vst3, /fn tuid_windows_com_layout_matches_guid_bytes/);
});

test('all interface IDs go through tuid() (no raw byte literals)', () => {
	const iidLines = vst3.split('\n').filter((l) => /^pub const IID_/.test(l));
	assert.ok(iidLines.length >= 15, `IID constants: ${iidLines.length}`);
	for (const line of iidLines) {
		assert.match(line, /= tuid\(0x[0-9A-F]{8}, 0x[0-9A-F]{8}, 0x[0-9A-F]{8}, 0x[0-9A-F]{8}\);/, line);
	}
});

test('setHostContext refusal no longer hard-fails factory open', () => {
	assert.doesNotMatch(lib, /stage=hostContext/);
	assert.match(lib, /let _result = unsafe \{ \(\(\*vtable\)\.set_host_context\)/);
});

test('createInstance staging still names the stage and decoded code', () => {
	assert.match(lib, /stage=createInstance/);
	assert.match(lib, /stage=initialize/);
	assert.match(vst3, /kNoInterface \(0x80004002 \/ -2147467262\)/);
});
