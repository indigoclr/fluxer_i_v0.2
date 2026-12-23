// SPDX-License-Identifier: AGPL-3.0-or-later
// VST3認可不通の根本調査（io指示 2026-12-22 09:58 JST）。
// 実走で確定したFAIL: ネイティブ restartFlags（認可完了後の
// restartComponent(kReloadComponent/kIoChanged) を読む口）は Rust にも
// index.d.ts にも在ったが、配布経路 index.js が export しておらず、
// Vst3Scan は欠落時に無言で 0 を返していた。認可が完了しても
// 再生成に到達できず未認可のままになる。既存テストは Rust 側の
// 文字列照合のみでこの欠落を通していた。
// ここでは接続点の一致（型宣言 = 配布export = IPC = preload）を
// 機械検証し、無言フォールバックの再発を止める。
// 実WaveShell/iLok認可・Windowsエディタ実表示は分離未閉のまま。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const readRoot = (p) => readFileSync(join(root, p), 'utf8');

const HOST_FUNCTIONS = [
	'enumerateClasses',
	'instantiate',
	'processBlock',
	'openEditor',
	'closeEditor',
	'getState',
	'restartFlags',
	'dispose',
];

test('index.d.ts declarations and index.js exports match exactly', () => {
	const dts = readRoot('fluxer_desktop/native/vst3-host/index.d.ts');
	const js = readRoot('fluxer_desktop/native/vst3-host/index.js');
	for (const name of HOST_FUNCTIONS) {
		assert.match(dts, new RegExp(`export declare const ${name}\\b`), `d.ts declares ${name}`);
		assert.match(
			js,
			new RegExp(`\\b${name}: binding \\? binding\\.${name} : null`),
			`index.js exports ${name} from the native binding`,
		);
	}
});

test('native Rust exports every host function under its JS name', () => {
	const lib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
	for (const name of HOST_FUNCTIONS) {
		assert.match(lib, new RegExp(`#\\[napi\\(js_name = "${name}"\\)\\]`), `Rust exports ${name}`);
	}
});

test('loadHost completeness check covers every host function', () => {
	// add43: native読込は別プロセス (Vst3HostMain) へ移行。完全性検査もそちら。
	const scan = readRoot('fluxer_desktop/src/engine/Vst3HostMain.ts');
	const check = scan.slice(scan.indexOf('hostModule = requireModule'), scan.indexOf('hostLoadError ='));
	for (const name of HOST_FUNCTIONS) {
		assert.match(check, new RegExp(`!hostModule\\.${name}\\b`), `completeness checks ${name}`);
	}
});

test('restart-flags IPC never silently reports 0 for a missing export', () => {
	// add43: main IPCは子へ委譲し、欠落は子側で表面化する (無言0禁止は維持)。
	const scan = readRoot('fluxer_desktop/src/main/Vst3Scan.ts');
	const handler = scan.slice(scan.indexOf("'vst3-restart-flags'"));
	assert.doesNotMatch(handler, /restartFlags \?[^:]*: 0/, 'no silent 0 fallback');
	const child = readRoot('fluxer_desktop/src/engine/Vst3HostMain.ts');
	assert.match(child, /throw new Error\('VST3ホストにrestartFlagsがありません/, 'missing export is surfaced');
});

test('preload exposes the restart-flags channel the renderer polls', () => {
	const preload = readRoot('fluxer_desktop/src/preload/index.ts');
	assert.match(preload, /vstRestartFlags:.*ipcRenderer\.invoke\('vst3-restart-flags'/);
	const engine = readRoot('fluxer_app/src/features/voice/studio2/engine.ts');
	assert.match(engine, /vstRestartFlags\?\.\(\{instanceId\}\)/, 'engine polls restart flags');
	assert.match(engine, /RESTART_RELOAD_MASK = 0b11/, 'reload/io-changed bits trigger retry');
});

test('module lifetime: factory cache holds modules, dispose never unloads', () => {
	const lib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
	assert.match(lib, /static FACTORY_CACHE/, 'process-lifetime factory cache');
	assert.match(lib, /open_factory_cached/, 'scan and instantiate share the cached factory');
	const dispose = lib.slice(lib.indexOf('pub fn dispose'));
	assert.doesNotMatch(dispose, /ExitDll|loader::unload/, 'slot dispose must not unload the module');
	// ExitDll/unload live only in Factory::drop (process exit at earliest).
	const drop = lib.slice(lib.indexOf('impl Drop for Factory'), lib.indexOf('fn open_factory('));
	assert.match(drop, /ExitDll/, 'ExitDll is confined to Factory::drop');
	assert.equal(lib.match(/loader::unload/g).length >= 1, true);
});

test('documented call order is wired in instantiate', () => {
	const lib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
	const inst = lib.slice(lib.indexOf('pub fn instantiate'), lib.indexOf('pub fn process_block'));
	const order = [
		'create_instance_with_fallback(', // add43: kNoInterfaceフォールバック
		'set_io_mode',
		'(*comp_vt).initialize,', // add43: initialize_with_fallback経由
		'get_controller_class_id',
		'(*ctrl_vt).initialize,',
		'set_component_handler',
		'((*cp_vt).connect)(component_cp.0, controller_cp.0)',
		'((*cp_vt2).connect)(controller_cp.0, component_cp.0)',
		'set_bus_arrangements',
		'activate_bus',
		'setup_processing',
		'((*comp_vt).set_state)',
		'set_component_state',
		'((*ctrl_vt).set_state)',
		'set_active',
		'set_processing',
	];
	let cursor = -1;
	for (const needle of order) {
		const at = inst.indexOf(needle, cursor + 1);
		assert.ok(at > cursor, `${needle} appears in documented order`);
		cursor = at;
	}
});

test('editor path: createView -> setFrame -> attached, removed on close', () => {
	const lib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
	const open = lib.slice(lib.indexOf('pub fn open_editor'), lib.indexOf('pub fn close_editor'));
	const order = ['create_view', 'is_platform_type_supported', 'get_size', 'set_frame', 'attached', 'on_size'];
	let cursor = -1;
	for (const needle of order) {
		const at = open.indexOf(needle, cursor + 1);
		assert.ok(at > cursor, `${needle} in editor order`);
		cursor = at;
	}
	assert.match(lib, /\(\*view_vt\)\.removed/, 'close removes the view');
});

test('hasEditor does not probe createView (auth deadlock, build34)', () => {
	const lib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
	const inst = lib.slice(lib.indexOf('pub fn instantiate'), lib.indexOf('pub fn process_block'));
	assert.match(inst, /has_editor: !controller\.is_null\(\)/);
	assert.doesNotMatch(inst, /create_view/, '未認可でnull→ボタン消失のデッドロック回避');
});
