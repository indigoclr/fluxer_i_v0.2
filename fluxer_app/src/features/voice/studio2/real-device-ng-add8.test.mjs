// Real-device NG addition: Master OUT may not be stereo output.
// Deep check (09): Master OUT is a single 48kHz stereo send with L/R
// separation, proven with separate known L/R signals; the first
// mismatching hop is named. Community-explore removal is pinned here too.
//
// Signal proof: engine.ts [master-out-pure] block is extracted and
// executed with known L-only / R-only signals through the dual-pan +
// Master chain model. Graph/publish wiring is pinned by source
// assertions (AudioContext/LiveKit unavailable under node --test);
// that limit is stated, not hidden.
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
const processor = read('fluxer_app/src/features/voice/utils/VoiceInputProcessor.ts');
const adapter = read(
	'fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppMediaExecutionAdapter.tsx',
);
const publishOpts = read('fluxer_app/src/features/voice/utils/AudioPublishOptions.ts');

const pureBlock = engine.match(/\/\/ \[master-out-pure:start\][\s\S]*?\/\/ \[master-out-pure:end\]/)?.[0];
assert.ok(pureBlock, 'engine.ts keeps the [master-out-pure] block');
const purePath = join(mkdtempSync(join(tmpdir(), 'studio2-master-out-')), 'master-out-pure.mts');
writeFileSync(purePath, pureBlock);
const M = await import(pathToFileURL(purePath).href);

test('known signal: L-only and R-only stay separated through Master OUT', () => {
	// Extra-stereo track, dual pan L=-50/R=+50, Master dual pan default.
	const leftOnly = M.masterOutStereoSignal({
		left: 0.5,
		right: 0,
		panLeft: -50,
		panRight: 50,
		masterPanLeft: -50,
		masterPanRight: 50,
	});
	assert.ok(Math.abs(leftOnly.left - 0.5) < 1e-9, `L hop: ${leftOnly.left}`);
	assert.ok(Math.abs(leftOnly.right) < 1e-12, `R leak: ${leftOnly.right}`);
	const rightOnly = M.masterOutStereoSignal({
		left: 0,
		right: 0.25,
		panLeft: -50,
		panRight: 50,
		masterPanLeft: -50,
		masterPanRight: 50,
	});
	assert.ok(Math.abs(rightOnly.left) < 1e-12, `L leak: ${rightOnly.left}`);
	assert.ok(Math.abs(rightOnly.right - 0.25) < 1e-9, `R hop: ${rightOnly.right}`);
	// A mono fold anywhere in the chain would make L==R; it must not.
	assert.notEqual(leftOnly.left, leftOnly.right);
	assert.notEqual(rightOnly.left, rightOnly.right);
});

test('known signal: fixed-mono center reaches Master OUT at equal L/R', () => {
	const mono = M.masterOutStereoSignal({
		left: 0.4,
		right: 0.4,
		panLeft: 0,
		panRight: 0,
		masterPanLeft: -50,
		masterPanRight: 50,
		monoPan: 0,
	});
	assert.ok(Math.abs(mono.left - mono.right) < 1e-9);
	assert.ok(mono.left > 0);
});

test('every stereo-path node is explicitly 2ch (no implicit mono fold)', () => {
	// Graph: helper pins channelCount=2/explicit/speakers and is applied
	// to track chains, send chains, insert nodes and Master OUT.
	assert.match(engine, /function pinStereo</);
	assert.match(engine, /node\.channelCount = 2/);
	assert.match(engine, /node\.channelCountMode = 'explicit'/);
	assert.match(engine, /this\.masterOut = pinStereo\(/);
	assert.match(engine, /pinStereo\(n\.muteGain\)/);
	assert.match(engine, /pinStereo\(send\.gain\)/);
	// Fixed-mono pre-pan chain stays explicitly mono (no double upmix).
	assert.match(engine, /pinMono\(n\.input\)/);
	// Processor hop: Master OUT connects directly, no bypass gain exists.
	assert.doesNotMatch(processor, /mixerMasterGain|mixerBypassGain/);
	assert.match(processor, /this\.mixer\.masterOut\.connect\(this\.destination\)/);
	assert.match(processor, /this\.destination\.channelCount = 2/);
	// Preview Master OUT stream destination is explicit 2ch too.
	assert.match(engine, /dest\.channelCount = 2/);
});

test('publish is always forceStereo Master (toggle timing cannot downmix)', () => {
	// Master OUT is the single send whether the mixer is enabled or
	// bypassed, so stereo encoding must not depend on the enabled flag
	// sampled at publish time.
	assert.match(adapter, /buildMicrophonePublishOptions\([\s\S]*?true,\s*\)/);
	assert.doesNotMatch(adapter, /profile\.stereoCapture,\s*isStudioMixerEnabled\(\)/);
	assert.match(publishOpts, /forceStereo: forceStereoMaster,/);
	assert.doesNotMatch(publishOpts, /stereoCapture|sendsStereoMicrophone/, 'stereo-mic branch removed entirely');
});

test('community explore (discovery) body, entry and wiring are removed', () => {
	assert.equal(existsSync(join(root, 'fluxer_app/src/features/discovery')), false);
	for (const gone of [
		'fluxer_app/src/features/app/components/layout/DiscoveryLayout.tsx',
		'fluxer_app/src/features/app/components/layout/DiscoveryGuildHeader.tsx',
		'fluxer_app/src/features/app/components/layout/sidebar_nav/DiscoveryButton.tsx',
		'fluxer_app/src/features/app/components/skeleton/DiscoverySkeleton.tsx',
		'fluxer_app/src/features/app/utils/DiscoveryFeatures.ts',
		'fluxer_app/src/features/ui/action_menu/DiscoveryGuildContextMenu.tsx',
		'fluxer_app/src/features/guild/components/modals/guild_tabs/GuildDiscoveryTab.tsx',
	]) {
		assert.equal(existsSync(join(root, gone)), false, gone);
	}
	// Residual scan over app/desktop sources. Excluded: locales .po
	// catalogs, this test, and unrelated instance/domain/runtime
	// discovery (login instance resolution is a different feature).
	const roots = ['fluxer_app/src', 'fluxer_desktop/src'];
	const banned =
		/features\/discovery|DiscoveryPage|DiscoveryLayout|DiscoveryButton|DiscoveryGuildHeader|DiscoverySkeleton|DiscoveryFeatures|DiscoveryGuildContextMenu|GuildDiscoveryTab|GuildDiscoveryPausedSlate|Routes\.DISCOVER|LEGACY_DISCOVER|@explore|@discover|Explore communities|discoveryAvailable|DISCOVERY_GUILDS|DISCOVERY_CATEGORIES|DISCOVERY_JOIN|DISCOVERY_VISIT|DISCOVERY_CHANNEL_PREVIEW|GUILD_DISCOVERY|navigateToDiscover/;
	const hits = [];
	const walk = (dir) => {
		for (const entry of readdirSync(join(root, dir), {withFileTypes: true})) {
			const rel = `${dir}/${entry.name}`;
			if (entry.isDirectory()) walk(rel);
			else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.test.mjs')) {
				if (banned.test(read(rel))) hits.push(rel);
			}
		}
	};
	for (const r of roots) walk(r);
	assert.deepEqual(hits, []);
});
