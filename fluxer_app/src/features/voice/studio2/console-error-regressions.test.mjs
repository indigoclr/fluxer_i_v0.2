// Console-error regressions (virtual-device mock run, 2026-12-22):
//  (1) [Router] initial guard check failed TypeError: Cannot read
//      properties of undefined (reading 'startsWith')
//  (2) InvalidStateError: Failed to set the 'channelCount' property on
//      'AudioNode': ChannelMerger: channelCount cannot be changed from 1
//
// Causes (both real code, not mock responses):
//  (1) RouterCore.matchUrl re-exec'd each ancestor route's pattern
//      against the full leaf URL. A parent path is a prefix
//      (/channels/:guildId) and does not match a child URL
//      (/channels/:guildId/:channelId), so the ancestor match got
//      params={} and channelsRoute.onEnter read guildId=undefined.
//      Ancestor params must be taken from the leaf match's groups,
//      restricted to the param names the ancestor path declares.
//  (2) engine.ts pinStereo() set channelCount=2 on the mono pan
//      ChannelMergerNode. A merger's channelCount is fixed at 1 by
//      spec (its output channel count is its input count, 2 here);
//      assigning it throws InvalidStateError and aborts graph
//      construction on mixer open. The merger must not be pinned;
//      the downstream muteGain stays pinned explicit-stereo.
//
// AudioContext is unavailable under node --test, so (2) is pinned by
// source assertions (same limit as the other studio2 tests); the
// harness re-run is the executable proof for both.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const routerCore = read('fluxer_app/src/features/platform/components/router/RouterCore.ts');
const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');

test('mechanism: parent pattern does not match child URL, leaf groups carry guildId', () => {
	const url = new URL('http://127.0.0.1/channels/200000000000000001/300000000000000002');
	assert.equal(new URLPattern({pathname: '/channels/:guildId'}).exec(url), null);
	const leaf = new URLPattern({pathname: '/channels/:guildId/:channelId'}).exec(url);
	assert.equal(leaf.pathname.groups.guildId, '200000000000000001');
	assert.equal(leaf.pathname.groups.channelId, '300000000000000002');
});

test('router: ancestor match params are derived from leaf groups, not an empty fallback', () => {
	assert.doesNotMatch(
		routerCore,
		/\{pathname: \{groups: \{\}\}\}/,
		'empty-groups fallback gives ancestor guards params={} (guildId undefined)',
	);
	assert.match(routerCore, /leafGroups/, 'matchUrl keeps the leaf exec groups for ancestors');
	assert.match(
		routerCore,
		/current\.path[^)]*matchAll\(|paramNames/,
		'ancestor params are restricted to the names its own path declares',
	);
});

test('mixer: ChannelMergerNode is never channelCount-pinned, stereo pin stays downstream', () => {
	assert.doesNotMatch(engine, /pin(?:Stereo|Mono)\(n\.monoMerger\)/, 'pinning a merger throws InvalidStateError');
	assert.match(engine, /monoMerger: ctx\.createChannelMerger\(2\)/, 'merger output is 2ch by construction');
	assert.match(engine, /n\.monoMerger\.connect\(n\.muteGain\)/);
	assert.match(engine, /pinStereo\(n\.muteGain\)/, 'downstream hop stays explicit stereo');
});
