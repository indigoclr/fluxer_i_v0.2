// SPDX-License-Identifier: AGPL-3.0-or-later
// io build31 NG (担当A): (1) VST3 loads but authorization does not pass,
// (2) built-in EQ/LIMITER etc. have no effect and parameters are not saved.
//
// Root causes pinned here (cause-first, no surface fix):
// - Built-in: profile writes failed silently forever on a corrupt profile
//   or quota error and every caller ignores the boolean, so knob edits
//   were never saved and refreshPluginParams re-read the old values
//   (no audible effect). A failed dynamics/VST worklet addModule was
//   cached for the graph lifetime with a silent passthrough, so
//   iGATE/iLIMIT stayed dead with no retry and no visible error.
// - VST3: scan enumerated a shell then ExitDll/FreeLibrary unloaded it,
//   and every slot dispose unloaded it again; licence engines
//   (Waves/iLok) do not survive that unload/reload cycle, so the plugin
//   loads but reports unauthorized. The host also claimed IBStream in
//   isInterfaceSupported while createInstance refused to vend it, and
//   restored plugin state before bus negotiation/setupProcessing, where
//   negotiation can discard it.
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
const hostLib = readRoot('fluxer_desktop/native/vst3-host/src/lib.rs');
const hostVst3 = readRoot('fluxer_desktop/native/vst3-host/src/vst3.rs');

// Execute the real dynamics worklet processors with a known signal:
// parameter effect is proven on PCM, and save -> reload -> PCM must match.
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

function runProcessor(cls, params, input) {
	const proc = new cls({processorOptions: {channels: 1}});
	proc.port.onmessage({data: {type: 'params', params}});
	const frames = input.length;
	const out = new Float32Array(frames);
	// Feed in 128-frame render quanta like the real worklet thread.
	for (let start = 0; start < frames; start += 128) {
		const slice = Float32Array.from(input.slice(start, start + 128));
		const outSlice = new Float32Array(slice.length);
		proc.process([[slice]], [[outSlice]]);
		out.set(outSlice, start);
	}
	return out;
}

test('iLIMIT/iGATE worklet DSP: known signal proves parameter effect on PCM', () => {
	const processors = loadDynamicsProcessors();
	const loud = Array.from({length: 4800}, () => 0.9);
	// Limiter ceiling -12dB with +24dB drive: output held at ceiling.
	const limited = runProcessor(
		processors.get('studio-limiter'),
		{gainDb: 24, ceilingDb: -12, kneeDb: 0, attackMs: 0.01, releaseMs: 1},
		loud,
	);
	const ceiling = 10 ** (-12 / 20);
	assert.ok(Math.max(...limited.map(Math.abs)) <= ceiling + 1e-6, 'ceiling held');
	assert.ok(Math.abs(limited[limited.length - 1]) > ceiling * 0.9, 'signal reaches ceiling, not silence');
	// Same signal, ceiling 0dB / no drive: passes at input level (params matter).
	const passed = runProcessor(
		processors.get('studio-limiter'),
		{gainDb: 0, ceilingDb: 0, kneeDb: 0, attackMs: 0.01, releaseMs: 1},
		loud,
	);
	assert.ok(Math.abs(passed[passed.length - 1] - 0.9) < 0.01, 'unity when params say so');
	// Gate: quiet signal below threshold with range -inf closes to silence.
	const quiet = Array.from({length: 4800}, () => 0.001);
	const gated = runProcessor(
		processors.get('studio-gate'),
		{thresholdDb: -20, rangeDb: -100, kneeDb: 0, attackMs: 1, releaseMs: 10},
		quiet,
	);
	assert.equal(gated[gated.length - 1], 0, 'gate closed = exact silence');
	const open = runProcessor(
		processors.get('studio-gate'),
		{thresholdDb: -60, rangeDb: -100, kneeDb: 0, attackMs: 1, releaseMs: 10},
		quiet,
	);
	assert.ok(Math.abs(open[open.length - 1] - 0.001) < 1e-5, 'gate open passes signal');
});

test('parameter save -> reload -> PCM identical (state round-trip)', () => {
	const processors = loadDynamicsProcessors();
	const params = {gainDb: 18, ceilingDb: -6, kneeDb: 6, attackMs: 0.5, releaseMs: 50};
	const input = Array.from({length: 2400}, (_, i) => 0.5 * Math.sin(i / 10));
	const before = runProcessor(processors.get('studio-limiter'), params, input);
	// Serialize exactly like the profile does (JSON) and reload into a
	// fresh processor instance, as after an app restart.
	const reloaded = JSON.parse(JSON.stringify(params));
	const after = runProcessor(processors.get('studio-limiter'), reloaded, input);
	assert.deepEqual([...after], [...before], 'reloaded params reproduce identical PCM');
});

test('profile write failure recovers instead of silently refusing forever', () => {
	// Corrupt profile: quarantine the unreadable bytes and start fresh so
	// later writes (plugin params, VST state, token) can succeed again.
	assert.match(engine, /STUDIO_PROFILE_QUARANTINE_KEY/, 'corrupt profile is quarantined, not kept as a permanent write block');
	assert.match(engine, /quarantineCorruptStudioProfile/, 'quarantine path exists');
	// Quota: prune the disposable debug log and retry the write once.
	assert.match(engine, /studio2-debug-log-v1/, 'quota recovery prunes the debug log key');
	assert.match(engine, /lastStudioProfileWriteError/, 'write failure is recorded, never silent');
	// The failure must surface on the facade the panel already renders.
	assert.match(engine, /profileWriteError\(\)/, 'facade exposes profile write error');
	const refresh = engine.slice(engine.indexOf('refreshPluginParams(): void', engine.indexOf('class StudioEngineFacade')));
	assert.match(refresh, /lastStudioProfileWriteError/, 'facade refresh surfaces the write error as lastError');
});

test('worklet module load failure is retried and surfaced, not cached dead', () => {
	// Dynamics: a failed addModule must clear the cached promise so the
	// next rebuild retries instead of passing through silently forever.
	const dyn = engine.slice(engine.indexOf('private makeDynamics'), engine.indexOf('private makePlugin'));
	assert.match(dyn, /this\.dynamicsWorkletReady = null/, 'dynamics load failure clears cached promise for retry');
	assert.match(dyn, /dynamicsWorkletError/, 'dynamics load failure is recorded');
	// Facade must expose it where the panel warning line can show it.
	assert.match(engine, /dynamicsWorkletError\(\)|get dynamicsWorkletError/, 'facade exposes dynamics worklet error');
	// VST bridge worklet: same retry rule.
	const vst = engine.slice(engine.indexOf('private async startVstInsert'), engine.indexOf('private pruneVstInserts'));
	assert.match(vst, /this\.vstWorkletReady = null/, 'VST worklet load failure clears cached promise for retry');
});

test('native host keeps plugin modules loaded for the process lifetime', () => {
	// Scan -> unload -> instantiate and dispose -> unload cycles drop the
	// licence session; factories are cached per module and shared.
	assert.match(hostLib, /FACTORY_CACHE/, 'factory cache exists');
	assert.match(hostLib, /Arc<Factory>/, 'instances share the cached factory');
	assert.match(hostLib, /fn open_factory_cached/, 'enumerate/instantiate share one loaded module');
	const enumerateFn = hostLib.slice(hostLib.indexOf('pub fn enumerate_classes'), hostLib.indexOf('// ---- instances'));
	assert.match(enumerateFn, /open_factory_cached/, 'scan enumeration uses the cached factory (no unload after scan)');
	const instantiateFn = hostLib.slice(hostLib.indexOf('pub fn instantiate'), hostLib.indexOf('pub fn process_block'));
	assert.match(instantiateFn, /open_factory_cached/, 'instantiate reuses the scanned module load');
	assert.doesNotMatch(instantiateFn, /open_factory\(/, 'instantiate never reloads the module');
});

test('host createInstance vends every interface isInterfaceSupported claims', () => {
	assert.match(hostVst3, /IID_BSTREAM/, 'IBStream is claimed');
	const create = hostVst3.slice(hostVst3.indexOf('fn host_create_instance'), hostVst3.indexOf('// IMessage'));
	assert.match(create, /IID_BSTREAM/, 'createInstance vends IBStream instead of refusing it');
	assert.match(create, /new_memory_stream/, 'IBStream is the real memory stream');
});

test('plugin state is restored after bus negotiation and setupProcessing', () => {
	const instantiateFn = hostLib.slice(hostLib.indexOf('pub fn instantiate'), hostLib.indexOf('pub fn process_block'));
	const setupAt = instantiateFn.indexOf('setup_processing');
	const stateAt = instantiateFn.indexOf('set_state');
	const activeAt = instantiateFn.indexOf('set_active');
	assert.ok(setupAt >= 0 && stateAt > setupAt, 'setState runs after setupProcessing (negotiation cannot discard it)');
	assert.ok(activeAt > stateAt, 'setState still runs before setActive');
});
