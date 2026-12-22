// Real-device NG addition: mic mixer preamp and input volume were two
// owners (studio profile fixed-mono inputPreampPercent + VoiceSettings
// inputVolume) applied in series, unsynced and double-gained. Single
// owner is VoiceSettings.inputVolume; the fixed-mono preamp is its view.
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
const processor = read('fluxer_app/src/features/voice/utils/VoiceInputProcessor.ts');

const pureSource = engine.match(/\/\/ \[mic-preamp-pure:start\][\s\S]*?\/\/ \[mic-preamp-pure:end\]/)?.[0];
assert.ok(pureSource, 'engine.ts keeps the [mic-preamp-pure] block');
const purePath = join(mkdtempSync(join(tmpdir(), 'studio2-mic-')), 'mic-pure.mts');
writeFileSync(purePath, pureSource);
const pureBlock = () => import(pathToFileURL(purePath).href);

test('fixed-mono preamp resolves to input volume, other tracks keep theirs', async () => {
	const {resolveMicPreampPercent} = await pureBlock();
	assert.equal(resolveMicPreampPercent('fixed-mono', 180, 60), 60);
	assert.equal(resolveMicPreampPercent('fixed-mono', undefined, 250), 200);
	assert.equal(resolveMicPreampPercent('extra-stereo', 180, 60), 180);
	assert.equal(resolveMicPreampPercent('bus', undefined, 60), 100);
});

test('saved profile carries no second mic preamp value', async () => {
	const {stripMicPreampForSave} = await pureBlock();
	const saved = stripMicPreampForSave([
		{id: 'fixed-mono', inputPreampPercent: 180},
		{id: 'extra-stereo', inputPreampPercent: 150},
	]);
	assert.ok(!('inputPreampPercent' in saved[0]));
	assert.equal(saved[1].inputPreampPercent, 150);
	assert.match(panel, /stripMicPreampForSave\(merged\)/);
	assert.match(engine, /resolveMicPreampPercent\(fallback\.kind, savedClean\.inputPreampPercent, VoiceSettings\.getInputVolume\(\)\)/);
});

test('panel syncs both directions through the single owner', () => {
	assert.match(panel, /VoiceSettings\.subscribe/);
	assert.match(panel, /VoiceSettingsCommands\.update\(\{inputVolume:/);
	assert.match(panel, /VoiceSettings\.getInputVolume\(\)/);
});

test('DSP applies the value once: mixer preamp owns it, processor volume unity', () => {
	assert.match(engine, /cfg\.kind === 'fixed-mono' \? VoiceSettings\.getInputVolume\(\) : cfg\.inputPreampPercent/);
	assert.match(processor, /setMixerOwnsInputVolume/);
	assert.match(processor, /this\.mixerOwnsInputVolume \? 100 : config\.inputVolumePercent/);
});
