// SPDX-License-Identifier: AGPL-3.0-or-later
// 余計機能（Plutonium/premium課金・Operator Pass・ギフト購入）除去の深層証明。
// 設定だけ消して本体を残す形を禁止する: 本体ディレクトリ・ルート・設定タブ・
// アップセル配線・テーマ変数まで残存検索0件であること。
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {join, relative} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const appRoot = fileURLToPath(new URL('../../../..', import.meta.url)); // fluxer_app/
const srcRoot = join(appRoot, 'src');

function walk(dir, out = []) {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else out.push(p);
	}
	return out;
}

const TEXT_EXT = /\.(ts|tsx|js|jsx|mjs|css|json|html)$/;

test('余計機能の本体ディレクトリが存在しない', () => {
	for (const rel of [
		'features/premium',
		'features/gift',
		'features/ui/plutonium_upsell',
		'features/app/components/dialogs/components/plutonium',
		'features/user/components/modals/tabs/operator_pass_tab',
		'media/images/premium',
	]) {
		assert.equal(existsSync(join(srcRoot, rel)), false, `残存: ${rel}`);
	}
});

test('plutonium / operator pass の残存検索が0件（src・scripts・rspack）', () => {
	const files = [
		...walk(srcRoot).filter((p) => TEXT_EXT.test(p) && !p.includes('/i18n/locales/')),
		...walk(join(appRoot, 'scripts')).filter((p) => TEXT_EXT.test(p)),
		join(appRoot, 'rspack.config.mjs'),
	].filter((p) => !p.endsWith('extra-features-removed.test.mjs'));
	const hits = [];
	for (const p of files) {
		const text = readFileSync(p, 'utf8');
		if (/plutonium|operator[ _]?pass/i.test(text)) hits.push(relative(appRoot, p));
	}
	assert.deepEqual(hits, [], `残存ファイル: ${hits.join(', ')}`);
});

test('premium課金・ギフト購入への import 配線が0件', () => {
	const files = walk(srcRoot).filter(
		(p) => /\.(ts|tsx)$/.test(p) && !p.endsWith('extra-features-removed.test.mjs'),
	);
	const hits = files.filter((p) =>
		/features\/(premium|gift)\//.test(readFileSync(p, 'utf8')),
	);
	assert.deepEqual(
		hits.map((p) => relative(appRoot, p)),
		[],
	);
});

test('課金設定タブとルートが存在しない', () => {
	const settings = readFileSync(
		join(srcRoot, 'features/user/components/settings_utils/SettingsConstants.tsx'),
		'utf8',
	);
	for (const tab of ["'plutonium'", "'subscriptions'", "'operator_pass'", "'gift_inventory'", "'payments'"]) {
		assert.equal(settings.includes(`type: ${tab}`), false, `設定タブ残存: ${tab}`);
	}
	const routes = readFileSync(join(srcRoot, 'app/Routes.ts'), 'utf8');
	assert.equal(/PLUTONIUM|@premium/.test(routes), false, 'ルート残存');
});
