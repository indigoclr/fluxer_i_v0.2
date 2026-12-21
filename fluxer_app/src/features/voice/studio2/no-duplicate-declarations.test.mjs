// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression guard for build #17 failure: StudioPanel.tsx contained a whole
// duplicated TrackStrip block (formatDb / TrackStripProps / TrackStrip each
// declared twice), which rspack rejected with
// "Identifier 'formatDb' has already been declared".
// This test fails if any studio2 source reintroduces a duplicated top-level
// value-space declaration (function/const/let/var/class/enum).
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import test from 'node:test';

const dir = 'fluxer_app/src/features/voice/studio2';
const decl = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|let|var|class|enum)\s+([A-Za-z_$][\w$]*)/;

test('studio2 sources have no duplicated top-level value declarations', () => {
	for (const name of readdirSync(dir)) {
		if (!/\.(ts|tsx)$/.test(name)) continue;
		const seen = new Map();
		const lines = readFileSync(`${dir}/${name}`, 'utf8').split('\n');
		lines.forEach((line, index) => {
			const match = decl.exec(line);
			if (!match) return;
			const prev = seen.get(match[1]);
			assert.equal(prev, undefined, `${name}: '${match[1]}' declared at line ${prev} and again at line ${index + 1}`);
			seen.set(match[1], index + 1);
		});
	}
});

test('StudioPanel declares formatDb and TrackStrip exactly once', () => {
	const panel = readFileSync(`${dir}/StudioPanel.tsx`, 'utf8');
	assert.equal(panel.match(/^function formatDb/gm)?.length, 1);
	assert.equal(panel.match(/^const TrackStrip:/gm)?.length, 1);
	assert.equal(panel.match(/^interface TrackStripProps/gm)?.length, 1);
});
