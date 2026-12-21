// Real-device NG additions: Discord mode top frame, PT mixer grammar,
// per-track Master gain removal. Red before, green after.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');

test('Discord mode starts below the Fluxer titlebar frame (上部枠に埋もれない)', () => {
	const mode = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');
	assert.match(mode, /top: 'var\(--native-titlebar-height, 32px\)'/);
	assert.doesNotMatch(mode, /position: 'fixed', inset: 0, zIndex: 900/);
});

test('no per-track Master gain remains in UI, engine, or saved profile shape', () => {
	const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
	const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
	for (const src of [panel, engine]) {
		assert.doesNotMatch(src, /sendToMasterDb|sendBypassMaster|sendMaster/);
	}
	// Routing to Master is direct unity, not a variable gain stage.
	assert.match(engine, /n\.muteGain\.connect\(master\.input\)/);
	assert.doesNotMatch(panel, /name: 'Master', value:/);
});

test('PT mixer grammar reflected with dummy as primary reference', () => {
	const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
	// Fixed section order labels: inserts, sends, I/O, pan, fader/meter, name.
	assert.match(panel, />INSERTS</);
	assert.match(panel, />SENDS</);
	// Sends A-E bank: A is the live Bus send, B-E are empty wells (no Master gain).
	assert.match(panel, /send-empty-well/);
	// Master strip pinned at the right edge while strips scroll.
	assert.match(panel, /position: isMaster \? 'sticky' : undefined/);
	assert.match(panel, /right: isMaster \? 0 : undefined/);
	// Fader announces dB and keeps Alt reset / Shift fine grammar visible.
	assert.match(panel, /aria-valuetext=\{formatDb\(track\.faderDb\)\}/);
	assert.match(panel, /Alt\+クリックでリセット、Shift で微調整/);
});
