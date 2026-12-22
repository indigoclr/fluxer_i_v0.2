// add42 子作業D (io build35 NG「ASIO対応」): ネイティブASIO入力の配線固定。
// 子Cの土台（callUiCore codec/判定）へ、win-asio-inputアドオン・
// main AsioInput・preload・型・同梱登録が実在で接続していることを固定する。
// 実Windows/ASIOドライバでの実機確認は分離未閉（この環境はLinux）。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {assessAsioSupport, asioSourceOf, parseAsioSource, sanitizeAsioDrivers} from './callUiCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..', '..', '..');
const readRepo = (p) => readFileSync(join(repo, p), 'utf8');

const addonIndex = readRepo('fluxer_desktop/native/win-asio-input/index.js');
const addonLib = readRepo('fluxer_desktop/native/win-asio-input/src/lib.rs');
const addonAsio = readRepo('fluxer_desktop/native/win-asio-input/src/asio.rs');
const addonConvert = readRepo('fluxer_desktop/native/win-asio-input/src/convert.rs');
const mainAsio = readRepo('fluxer_desktop/src/main/AsioInput.ts');
const ipcHandlers = readRepo('fluxer_desktop/src/main/IpcHandlers.ts');
const preload = readRepo('fluxer_desktop/src/preload/index.ts');
const types = readRepo('fluxer_desktop/src/common/Types.ts');
const electronDts = readRepo('fluxer_app/src/types/electron.d.ts');
const desktopPkg = JSON.parse(readRepo('fluxer_desktop/package.json'));
const builder = readRepo('fluxer_desktop/electron-builder.config.cjs');
const buildScript = readRepo('fluxer_desktop/scripts/build.mjs');
const ciNative = readRepo('tools/ci/src/desktop_native.rs');
const ciDesktop = readRepo('tools/ci/src/desktop.rs');
const rootCargo = readRepo('Cargo.toml');
const preflight = JSON.parse(readRepo('fluxer_desktop/src/main/NativeModulePreflightModules.json'));

test('ASIO codec/判定: ネイティブ一覧の形（{id:CLSID,name}）と往復する', () => {
	const clsid = '{12345678-1234-1234-1234-1234567890AB}';
	assert.equal(parseAsioSource(asioSourceOf(clsid)), clsid);
	const drivers = sanitizeAsioDrivers([{id: clsid, name: 'RME Fireface ASIO'}]);
	assert.deepEqual(drivers, [{id: clsid, name: 'RME Fireface ASIO'}]);
	// main listAsioDriversの戻り（platform/nativeBridge/drivers）をそのまま判定へ渡せる。
	assert.equal(
		assessAsioSupport({platform: 'win32', nativeBridge: true, drivers}).state,
		'available',
	);
	assert.equal(
		assessAsioSupport({platform: 'win32', nativeBridge: false, drivers}).state,
		'unavailable',
	);
});

test('ASIO非Windows: アドオンJSは空一覧・明示エラー（見せかけの選択肢を作らない）', () => {
	if (process.platform === 'win32') return; // 実機側は分離未閉
	const require = createRequire(import.meta.url);
	const addon = require(join(repo, 'fluxer_desktop/native/win-asio-input/index.js'));
	assert.equal(addon.isSupported(), false);
	assert.deepEqual(addon.listDrivers(), []);
	assert.throws(() => addon.startCapture('{12345678-1234-1234-1234-1234567890AB}'), /Windows専用/);
	assert.equal(addon.stopCapture(1), false);
});

test('ASIOネイティブ: レジストリ列挙・COM生成・createBuffers・bufferSwitchが実在する', () => {
	assert.match(addonAsio, /SOFTWARE\\\\ASIO/);
	assert.match(addonAsio, /RegEnumKeyExW/);
	assert.match(addonAsio, /CoCreateInstance/);
	assert.match(addonAsio, /create_buffers/);
	assert.match(addonLib, /buffer_switch/);
	assert.match(addonLib, /drain_48k/);
	// SDKヘッダ同梱なし・自前宣言であることの明記。
	assert.match(addonAsio, /No Steinberg ASIO SDK/);
	assert.doesNotMatch(addonAsio, /#include|asio\.h|iasiodrv\.h/);
});

test('ASIO変換: 主要サンプル形式とDSD拒否が固定されている', () => {
	for (const name of ['Int16LSB', 'Int24LSB', 'Int32LSB', 'Float32LSB', 'Float64LSB', 'Int32LSB24']) {
		assert.match(addonConvert, new RegExp(name), name);
	}
	assert.match(addonConvert, /DSDInt8LSB1/);
	assert.match(addonLib, /unsupported-sample-type/);
});

test('ASIO配線: main IPC・preload・型が同じチャンネル名で接続している', () => {
	for (const channel of ['asio-list-drivers', 'asio-start-input', 'asio-stop-input', 'asio-get-stats']) {
		assert.match(mainAsio, new RegExp(`ipcMain\\.handle\\(\\s*'${channel}'`), channel);
		assert.match(preload, new RegExp(`ipcRenderer\\.invoke\\('${channel}'`), channel);
	}
	for (const channel of ['asio-input:frame', 'asio-input:error']) {
		assert.match(mainAsio, new RegExp(`'${channel}'`), channel);
		assert.match(preload, new RegExp(`'${channel}'`), channel);
	}
	assert.match(ipcHandlers, /registerAsioInputHandlers\(\)/);
	for (const api of ['listAsioDrivers', 'startAsioInput', 'stopAsioInput', 'onAsioInputFrame', 'onAsioInputError']) {
		assert.match(preload, new RegExp(api), `preload ${api}`);
		assert.match(types, new RegExp(api), `Types ${api}`);
		assert.match(electronDts, new RegExp(api), `electron.d.ts ${api}`);
	}
	// PCM契約: 48kHzステレオFloat32。
	assert.match(mainAsio, /sampleRate: 48000/);
	assert.match(mainAsio, /channels: 2/);
});

test('ASIO同梱: 依存・ビルド・パッケージ・preflight登録が揃っている', () => {
	assert.equal(desktopPkg.optionalDependencies['@fluxer/win-asio-input'], 'file:./native/win-asio-input');
	assert.match(rootCargo, /fluxer_desktop\/native\/win-asio-input/);
	assert.match(ciNative, /package_dir: "win-asio-input"/);
	assert.match(ciNative, /crate_name: "fluxer_win_asio_input"/);
	assert.match(ciDesktop, /"win-asio-input",/);
	assert.match(buildScript, /'@fluxer\/win-asio-input'/);
	assert.match(buildScript, /dirName: 'win-asio-input'/);
	assert.match(builder, /'@fluxer\/win-asio-input'/);
	assert.match(builder, /node_modules\/@fluxer\/win-asio-input\/\*\.node/);
	const entry = preflight.find((e) => e.name === '@fluxer/win-asio-input');
	assert.deepEqual(entry, {name: '@fluxer/win-asio-input', platforms: ['win32'], severity: 'degraded'});
});
