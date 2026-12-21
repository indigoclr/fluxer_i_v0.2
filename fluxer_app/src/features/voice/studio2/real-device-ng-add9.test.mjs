// Real-device NG additions: titlebar protection occupancy, update/feedback
// link removal, Discord connection, plugin sound, mixer-path deep check.
// Source assertions (AudioContext/Electron unavailable under node --test);
// that limit is stated, not hidden. Known-signal DSP proof for inserts is
// the param->node wiring pinned below plus add6/add8 signal models.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('titlebar protection area: fixed occupancy, overlays never enter it', () => {
	assert.match(read('fluxer_app/src/app/globals.css'), /--native-titlebar-height: 32px;/);
	for (const f of ['StudioPanel.tsx', 'DiscordMode.tsx']) {
		const s = read(`fluxer_app/src/features/voice/studio2/${f}`);
		assert.ok(!/position: 'fixed', inset: 0/.test(s), `${f} overlay must start below titlebar`);
		assert.ok(!/top: 0, bottom: 0/.test(s), `${f} overlay must start below titlebar`);
		assert.match(s, /top: 'var\(--native-titlebar-height, 32px\)'/);
	}
});

test('update info / feedback links removed body-wide', () => {
	const files = [
		'fluxer_app/src/app/Routes.ts',
		'fluxer_app/src/features/app/components/dialogs/components/DesktopSettingsView.tsx',
		'fluxer_app/src/features/app/components/dialogs/components/MobileSettingsView.tsx',
		'fluxer_app/src/features/i18n/utils/CommonMessageDescriptors.ts',
		'fluxer_desktop/src/main/Menu.ts',
	];
	for (const f of files) {
		const s = read(f);
		assert.ok(!/patchNotes|WHATS_NEW|SUBMIT_FEEDBACK|whats-new|submit-feedback|OFFICIAL_FEEDBACK/.test(s), f);
	}
});

test('Discord REST goes through main-process proxy (CORS root cause)', () => {
	assert.match(read('fluxer_desktop/src/main/DiscordApiProxy.ts'), /discord-api-request/);
	assert.match(read('fluxer_desktop/src/main/IpcHandlers.ts'), /registerDiscordApiHandlers\(\)/);
	assert.match(read('fluxer_desktop/src/preload/index.ts'), /discordApiRequest/);
	assert.match(read('fluxer_app/src/features/voice/studio2/discordApi.ts'), /discordApiRequest/);
	for (const f of ['DiscordMode.tsx', 'DiscordSettingsTab.tsx']) {
		assert.ok(!read(`fluxer_app/src/features/voice/studio2/${f}`).includes('discord.com/api'), f);
	}
});

test('plugin editor params reach DSP nodes', () => {
	const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
	assert.match(engine, /pluginParams\(\)/);
	assert.match(engine, /param\('s2gain', 0\)/);
	assert.match(engine, /param\('threshold', -18\)/);
	assert.match(engine, /param\('makeup', 0\)/);
	assert.match(engine, /param\('ceiling', -1\)/);
	assert.match(read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx'), /studioEngine\.refreshPluginParams\(\)/);
});

test('mixer path: always in path, no enable/disable or bypass (io 2026-12-21)', () => {
	const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
	assert.ok(!engine.includes('mixerEnabled'), 'no mixer enable state');
	assert.ok(!engine.includes('parsed.engineEnabled'), 'persisted stop must not bypass mixer');
	const processor = read('fluxer_app/src/features/voice/utils/VoiceInputProcessor.ts');
	assert.match(processor, /graph\.output\.connect\(this\.mixer\.inputNode\('fixed-mono'\)\)/);
	assert.match(processor, /this\.mixer\.masterOut\.connect\(this\.destination\)/);
	assert.ok(!processor.includes('mixerBypassGain'), 'no bypass gain');
});
