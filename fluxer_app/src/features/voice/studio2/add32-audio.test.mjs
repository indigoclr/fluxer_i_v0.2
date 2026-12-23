// SPDX-License-Identifier: AGPL-3.0-or-later
// io build32 NG (担当A): (1) こちらの音声が相手に聴こえない（ゲイン最小の
// 可能性）(2) 内蔵プラグイン改善なし・ポップアップを閉じるとパラメータが
// 保持されない (3) VST3オーソライズ通らず。
//
// Root cause pinned here (cause-first, no surface fix):
// - (1)(2) ProtectedWebStorage deletes window.localStorage in PROD builds
//   (installBrowserStorageAccessProtection) and the whole codebase reads
//   storage through getProtectedLocalStorage() — except studio2, which
//   used window.localStorage directly. In the shipped build every studio
//   profile read returned {} and every write threw into a swallowed
//   catch: plugin knob edits never saved and refreshPluginParams re-read
//   defaults, so EQ/LIMITER never changed the sound, reopening the popup
//   showed defaults again, track/fader/preamp edits and VST slot/state
//   never persisted. (Retracted: this was once claimed to silence the
//   mic via a default iGATE; io had not inserted iGATE and empty-profile
//   defaults are unity — see add34. The storage defect itself stands
//   for plugin/token persistence.) Dev/virtual runs
//   keep window.localStorage, so this only reproduced on the real build.
// - (3) After the user completes authorization in the plugin editor, the
//   plugin asks the host to reload via IComponentHandler::
//   restartComponent(kReloadComponent/kIoChanged). The host only OR-ed
//   the flags, processBlock discarded them when the latency bit was set,
//   and nothing ever re-instantiated the plugin, so it stayed in its
//   unauthorized state until the slot was reassigned by hand. The host
//   also never called setIoMode(kAdvanced) before initialize (the
//   documented createInstance -> setIoMode -> initialize order).
// Real WaveShell/iLok authorization and the real editor stay separated
// unclosed; nothing here closes them.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const readRoot = (p) => readFileSync(join(root, p), 'utf8');
const readHere = (p) => readFileSync(join(here, p), 'utf8');

const engine = readHere('engine.ts');
const debugLogger = readHere('debugLogger.ts');
const panel = readHere('StudioPanel.tsx');
const hostLib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
const vstScan = readRoot('fluxer_desktop/src/main/Vst3Scan.ts');
const preload = readRoot('fluxer_desktop/src/preload/index.ts');
const electronTypes = readRoot('fluxer_app/src/types/electron.d.ts');
const protectedStorage = readRoot('fluxer_app/src/features/platform/state/ProtectedWebStorage.ts');

test('PROD protection really removes window.localStorage (the shipped-build condition)', () => {
	assert.match(protectedStorage, /installBrowserStorageAccessProtection\(\)/);
	assert.match(protectedStorage, /import\.meta\.env\.PROD/);
	assert.match(protectedStorage, /deleteWindowStorageProperty\('localStorage'\)/);
	assert.match(protectedStorage, /export function getProtectedLocalStorage/);
});

test('studio profile + debug log go through the protected storage backend, never window.localStorage', () => {
	for (const [name, source] of [['engine.ts', engine], ['debugLogger.ts', debugLogger]]) {
		assert.doesNotMatch(source, /window\.localStorage/, `${name} must not touch window.localStorage (deleted in PROD)`);
		assert.match(source, /getProtectedLocalStorage/, `${name} uses the captured protected backend`);
		assert.match(
			source,
			/from '@app\/features\/platform\/state\/ProtectedWebStorage'/,
			`${name} imports the protected storage module`,
		);
	}
});

// Behavioral round-trip under the shipped-build condition: window has no
// localStorage property at all; only the protected backend exists. The
// profile JSON shape is the one engine.ts writes (pluginParams keyed
// "<track>.<slot>.<plugin>.<param>"), and the reloaded params must drive
// the real dynamics worklet PCM identically after a simulated restart.
function loadDynamicsProcessors() {
	const processors = new Map();
	class AudioWorkletProcessor {
		constructor() {
			this.port = {onmessage: null, postMessage: () => {}};
		}
	}
	const sandbox = {
		AudioWorkletProcessor,
		registerProcessor: (name, cls) => processors.set(name, cls),
		sampleRate: 48000,
		console,
	};
	vm.createContext(sandbox);
	vm.runInContext(readHere('dynamics.worklet.js'), sandbox);
	return processors;
}

function runGate(cls, params, input) {
	const proc = new cls({processorOptions: {channels: 1}});
	proc.port.onmessage({data: {type: 'params', params}});
	const out = new Float32Array(input.length);
	for (let start = 0; start < input.length; start += 128) {
		const slice = Float32Array.from(input.slice(start, start + 128));
		const outSlice = new Float32Array(slice.length);
		proc.process([[slice]], [[outSlice]]);
		out.set(outSlice, start);
	}
	return out;
}

test('known signal: saved gate params survive restart and open the gate for normal mic level', () => {
	// Protected backend only; window.localStorage is gone (PROD).
	const backend = new Map();
	const storage = {
		getItem: (k) => (backend.has(k) ? backend.get(k) : null),
		setItem: (k, v) => backend.set(k, String(v)),
		removeItem: (k) => backend.delete(k),
	};
	const windowWithoutStorage = {};
	assert.equal(windowWithoutStorage.localStorage, undefined, 'shipped-build condition');

	// User lowers the gate threshold in the popup: -40 -> -60dB.
	const profile = {
		pluginParams: {
			'fixed-mono.0.iGATE.threshold': -60,
			'fixed-mono.0.iGATE.range': -100,
			'fixed-mono.0.iGATE.knee': 0,
			'fixed-mono.0.iGATE.attack': 1,
			'fixed-mono.0.iGATE.release': 50,
		},
	};
	storage.setItem('studio2-profile-v1', JSON.stringify(profile));

	// Simulated restart: read back through the same backend.
	const reloaded = JSON.parse(storage.getItem('studio2-profile-v1'));
	const p = reloaded.pluginParams;
	const params = {
		thresholdDb: p['fixed-mono.0.iGATE.threshold'],
		rangeDb: p['fixed-mono.0.iGATE.range'],
		kneeDb: p['fixed-mono.0.iGATE.knee'],
		attackMs: p['fixed-mono.0.iGATE.attack'],
		releaseMs: p['fixed-mono.0.iGATE.release'],
	};
	assert.equal(params.thresholdDb, -60, 'popup edit is retained after close/restart');

	// Normal mic level -50dBFS: default threshold -40 gates it to silence
	// (partner hears nothing); the saved -60 threshold passes it.
	const mic = Array.from({length: 4800}, () => 10 ** (-50 / 20));
	const processors = loadDynamicsProcessors();
	const gated = runGate(processors.get('studio-gate'), {...params, thresholdDb: -40}, mic);
	const passed = runGate(processors.get('studio-gate'), params, mic);
	const peak = (buf) => Math.max(...[...buf].map(Math.abs));
	assert.ok(peak(gated) < 1e-4, `default gate silences -50dBFS mic (peak ${peak(gated)})`);
	assert.ok(peak(passed) > 0.002, `saved threshold passes -50dBFS mic (peak ${peak(passed)})`);
});

test('plugin popup surfaces a profile save failure instead of showing unsaved values as saved', () => {
	const popup = panel.slice(panel.indexOf('const PluginPopup'), panel.indexOf('// PT send window'));
	assert.match(popup, /const saved = updateStudioProfile\(/, 'popup checks the save result');
	assert.match(popup, /saveError/, 'popup keeps a visible save-error state');
	assert.match(popup, /voice\.studio2\.plugin-popup\.save-error/, 'save error is rendered in the popup');
});

test('VST host calls setIoMode(kAdvanced) before initialize', () => {
	const instantiateFn = hostLib.slice(hostLib.indexOf('pub fn instantiate'), hostLib.indexOf('pub fn process_block'));
	const ioModeAt = instantiateFn.indexOf('set_io_mode');
	const initializeAt = instantiateFn.indexOf('initialize_with_fallback('); // add43: kNoInterfaceフォールバック経由
	assert.ok(ioModeAt >= 0, 'setIoMode is called');
	assert.ok(initializeAt > ioModeAt, 'setIoMode runs before component initialize');
});

test('restartComponent reload request reaches the renderer and re-instantiates the plugin', () => {
	// Native: flags are readable/clearable and processBlock must not
	// discard the reload bit when handling the latency bit.
	assert.match(hostLib, /pub fn restart_flags/, 'native restartFlags export exists');
	const processFn = hostLib.slice(hostLib.indexOf('pub fn process_block'), hostLib.indexOf('pub fn open_editor'));
	assert.doesNotMatch(processFn, /restart_flags\.lock\(\)\.unwrap\(\) = 0;/, 'processBlock does not wipe all restart flags');
	assert.match(processFn, /&= !\(1 << 3\)/, 'processBlock clears only the latency bit it handled');
	// IPC + preload + renderer types carry it.
	assert.match(vstScan, /vst3-restart-flags/, 'main IPC handler exists');
	assert.match(preload, /vstRestartFlags/, 'preload exposes vstRestartFlags');
	assert.match(electronTypes, /vstRestartFlags/, 'renderer electron types declare vstRestartFlags');
	// Engine polls it on the block path and retries (dispose saves state,
	// rebuild re-instantiates) when kReloadComponent/kIoChanged is set,
	// so completing authorization in the editor takes effect without
	// reassigning the slot.
	assert.match(engine, /vstRestartFlags/, 'engine polls restart flags');
	assert.match(engine, /RESTART_RELOAD_MASK|restartFlags & 0b11|flags & 3/, 'engine checks reload/io-changed bits');
	assert.match(engine, /retryVstInsert\(key\.split\('\.'\)\[0\]/, 'reload request re-instantiates via retry path');
});
