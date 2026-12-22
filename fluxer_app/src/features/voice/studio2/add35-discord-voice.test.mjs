// SPDX-License-Identifier: AGPL-3.0-or-later
// build32 NG: Discordボイスチャンネルをクリックしても参加できない。
// Root cause: openChannel only switched to a call-shaped screen and
// showed 未接続; no join path existed. The fix is a real transport in
// the desktop main process (bot gateway op4 -> both voice events ->
// voice gateway v8 -> UDP RTP + DAVE MLS + Opus), Master OUT PCM tap
// on the send side, standard-device playback on receive. These tests
// pin the wiring across renderer/preload/main/packaging so the click
// path cannot silently regress to a display-only screen. Protocol
// behavior itself is proven by the mock-server proof
// (virtual-device-check/discord-voice-proof, 20/20) and the desktop
// unit tests for the pure helpers.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..', '..', '..');
const readRepo = (p) => readFileSync(join(repo, p), 'utf8');
const readHere = (p) => readFileSync(join(here, p), 'utf8');

test('voice channel click joins instead of showing 未接続', () => {
	const mode = readHere('DiscordMode.tsx');
	assert.match(mode, /joinDiscordVoice\(\{token: currentToken\(\), guildId: gid, channelId: c\.id\}\)/);
	assert.doesNotMatch(mode, /音声送受信は未実装/);
	assert.doesNotMatch(mode, /Discord voice transport is not implemented/);
	// Call panel controls: self mute/deafen/leave + voice members.
	assert.match(mode, /discord\.mode\.call-panel\.leave-voice/);
	assert.match(mode, /discord\.mode\.call-panel\.self-mute/);
	assert.match(mode, /discord\.mode\.call-panel\.voice-members/);
	assert.match(mode, /サーバーミュート/);
});

test('renderer voice module sends Master OUT and plays received PCM', () => {
	const voice = readHere('discordVoice.ts');
	assert.match(voice, /subscribeMasterPcm/);
	assert.match(voice, /ensurePreview\(loadStudioTrackConfigs\(\)\)/);
	assert.match(voice, /discordVoiceSendPcm/);
	assert.match(voice, /onDiscordVoiceRecvPcm/);
	assert.match(voice, /ctx\.destination/);
	const engine = readHere('engine.ts');
	assert.match(engine, /subscribeMasterPcm/);
	assert.match(engine, /masterOut\.connect\(tap\)/);
	assert.match(engine, /externalMasterConsumer/);
});

test('IPC channels match across main, preload and renderer types', () => {
	const main = readRepo('fluxer_desktop/src/main/DiscordVoice.ts');
	const preload = readRepo('fluxer_desktop/src/preload/index.ts');
	const types = readRepo('fluxer_app/src/types/electron.d.ts');
	const handlers = readRepo('fluxer_desktop/src/main/IpcHandlers.ts');
	for (const channel of [
		'discord-voice-join',
		'discord-voice-leave',
		'discord-voice-self-state',
		'discord-voice-disconnect',
		'discord-voice-state-get',
		'discord-voice-send-pcm',
		'discord-voice-state',
		'discord-voice-recv-pcm',
	]) {
		assert.ok(main.includes(channel), `main missing ${channel}`);
		assert.ok(preload.includes(channel), `preload missing ${channel}`);
	}
	assert.match(handlers, /registerDiscordVoiceHandlers\(\)/);
	assert.match(types, /discordVoiceJoin\?/);
	assert.match(types, /interface DiscordVoiceState/);
});

test('transport follows official procedure and DAVE gate', () => {
	const main = readRepo('fluxer_desktop/src/main/DiscordVoice.ts');
	// Both events required before voice WS.
	assert.match(main, /!this\.pendingSessionId \|\| !this\.pendingServer/);
	assert.match(main, /max_dave_protocol_version: davey\.DAVE_PROTOCOL_VERSION/);
	assert.match(main, /aead_aes256_gcm_rtpsize/);
	// DAVE opcodes 21-31 handling present.
	for (const op of ['case 21', 'case 22', 'case 24', 'case 25', 'case 27', 'case 29', 'case 30']) {
		assert.ok(main.includes(op), `missing DAVE ${op}`);
	}
	assert.match(main, /sendVoiceBinary\(26/);
	assert.match(main, /sendVoiceJson\(23/);
	assert.match(main, /sendVoiceJson\(31/);
	// Plaintext drop gate while MLS cannot encrypt.
	assert.match(main, /!this\.dave\.canEncrypt/);
	assert.match(main, /encryptOpus/);
	// Speaking + silence frames.
	assert.match(main, /sendVoiceJson\(5, \{speaking: 1/);
	assert.match(main, /0xf8, 0xff, 0xfe/);
});

test('DAVE/Opus dependencies are packaged for portable', () => {
	const pkg = JSON.parse(readRepo('fluxer_desktop/package.json'));
	assert.equal(pkg.dependencies['@snazzah/davey'], '0.2.1');
	assert.equal(pkg.dependencies.opusscript, '0.1.1');
	const lock = readRepo('pnpm-lock.yaml');
	assert.match(lock, /@snazzah\/davey@0\.2\.1/);
	assert.match(lock, /opusscript@0\.1\.1/);
	const build = readRepo('fluxer_desktop/scripts/build.mjs');
	assert.match(build, /'@snazzah\/davey'/);
	assert.match(build, /'opusscript'/);
	const builder = readRepo('fluxer_desktop/electron-builder.config.cjs');
	assert.match(builder, /node_modules\/@snazzah\/davey\/\*\*\/\*/);
	assert.match(builder, /node_modules\/opusscript\/\*\*\/\*/);
});
