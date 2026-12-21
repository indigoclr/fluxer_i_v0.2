// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression guard for build #18 failure: removing the voice-profile menu
// left `{isInput && ()}` in VoiceSettingsMenus.tsx, an empty parenthesized
// expression that rspack/swc rejected ("Parenthesized expression cannot be
// empty"). This test fails if any app/desktop source reintroduces an
// `&& ()` / `|| ()` empty-expression leftover from a removal.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';

const roots = ['fluxer_app/src', 'fluxer_desktop/src'];
const emptyExpr = /(?:&&|\|\|)\s*\(\s*\)/g;

function* sources(dir) {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) yield* sources(path);
		else if (/\.(ts|tsx)$/.test(name)) yield path;
	}
}

test('no empty parenthesized expression after && or || in app/desktop sources', () => {
	const hits = [];
	for (const root of roots) {
		for (const path of sources(root)) {
			const text = readFileSync(path, 'utf8');
			for (const match of text.matchAll(emptyExpr)) {
				hits.push(`${path}:${text.slice(0, match.index).split('\n').length}`);
			}
		}
	}
	assert.deepEqual(hits, []);
});
