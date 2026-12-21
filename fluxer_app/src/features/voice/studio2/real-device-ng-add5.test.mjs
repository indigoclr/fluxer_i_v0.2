// Real-device NG additions 5: quick switcher body removal.
// Spec: 本体・配線・保存項目まで削除。元々あるショートカットキーは削除し
// 既存割当を残さず一から割り当てられる。Red before, green after.
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs';
import {dirname, join, relative} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');
const self = relative(root, fileURLToPath(import.meta.url));

const RESIDUAL = /quickSwitcher|quick-switcher|nav_quick_switcher|QUICK_SWITCHER|quick_switcher|quick switcher/i;

function* walk(dir) {
	for (const entry of readdirSync(join(root, dir))) {
		const rel = join(dir, entry);
		if (rel.includes('/locales/') || rel === self) continue;
		if (statSync(join(root, rel)).isDirectory()) yield* walk(rel);
		else yield rel;
	}
}

test('no quick switcher residue in app, desktop, or common sources (locales excluded)', () => {
	const hits = [];
	for (const dir of ['fluxer_app/src', 'fluxer_desktop/src', 'fluxer_common/js']) {
		for (const file of walk(dir)) {
			if (RESIDUAL.test(readFileSync(join(root, file), 'utf8'))) hits.push(file);
		}
	}
	assert.deepEqual(hits, []);
});

test('quick switcher body files are deleted', () => {
	for (const file of [
		'fluxer_app/src/features/search/commands/QuickSwitcherCommands.tsx',
		'fluxer_app/src/features/search/components/bottomsheets/QuickSwitcherBottomSheet.tsx',
		'fluxer_app/src/features/search/components/quick_switcher/QuickSwitcherModal.tsx',
		'fluxer_app/src/features/search/components/quick_switcher/QuickSwitcherConstants.ts',
		'fluxer_app/src/features/search/state/QuickSwitcher.tsx',
		'fluxer_app/src/features/search/state/QuickSwitcherAccountResults.ts',
		'fluxer_app/src/features/search/state/QuickSwitcherCandidateBuilder.ts',
		'fluxer_app/src/features/search/state/QuickSwitcherEscapeIntent.ts',
		'fluxer_app/src/features/search/state/QuickSwitcherOtherAccounts.ts',
		'fluxer_app/src/features/search/state/QuickSwitcherResultConverters.ts',
		'fluxer_app/src/features/search/state/QuickSwitcherResultGenerators.ts',
		'fluxer_app/src/features/search/state/QuickSwitcherSelection.ts',
		'fluxer_app/src/features/search/state/QuickSwitcherTypes.ts',
		'fluxer_app/src/features/search/utils/QuickSwitcherModalUtils.tsx',
		'fluxer_common/js/fluxer-constants/src/QuickSwitcherConstants.ts',
		'fluxer_app/src/features/desktop_tabs/state/TabsSearchAnswer.ts',
	]) {
		assert.equal(existsSync(join(root, file)), false, file);
	}
});

test('entries are gone: portal, overlay, DM search field, keybinds, desktop IPC', () => {
	assert.doesNotMatch(read('fluxer_app/src/app/App.tsx'), /PORTAL_ID|quickSwitcherPortal/);
	assert.doesNotMatch(read('fluxer_app/src/app/AppBootstrap.tsx'), /preloadModal|preloadAfterMount/);
	assert.doesNotMatch(
		read('fluxer_app/src/features/app/components/layout/GlobalOverlays.tsx'),
		/BottomSheet|isOpen/,
	);
	const dmList = read('fluxer_app/src/features/channel/components/direct_message/DirectMessageList.tsx');
	assert.doesNotMatch(dmList, /dmListHeader|mobileHeaderButton|MagnifyingGlassIcon/);
	// The rest of the mobile DM header (add friends) survives.
	assert.match(dmList, /Add friends/);
	assert.doesNotMatch(read('fluxer_app/src/features/input/state/input_keybind/KeybindCommands.ts'), /nav_quick/);
	assert.doesNotMatch(
		read('fluxer_common/js/fluxer-desktop-ipc/src/DesktopTabsContract.ts'),
		/desktop-(tabs|strip):quick|onQuickSwitcher|openQuickSwitcher/,
	);
	assert.doesNotMatch(read('fluxer_app/src/tabstrip/StripStore.ts'), /quickSwitcherTabId|openQuickSwitcher/);
});

test('saved keybind assignments for removed actions are dropped on load', () => {
	const keybind = read('fluxer_app/src/features/input/state/InputKeybind.ts');
	// Unknown (removed) actions resolve to null and are filtered out, both
	// from persisted custom keybinds and from synced settings.
	assert.match(keybind, /return action === null \? \[\] : \[\{\.\.\.entry, action\}\]/);
	assert.match(keybind, /\.filter\(\(entry\) => entry\.action === null \|\| isKeybindCommand\(entry\.action\)\)/);
	// Account keybind storage only keeps known account actions.
	assert.match(read('fluxer_app/src/features/input/state/AccountKeybinds.ts'), /isAccountKeybindCommand\(entry\.action\)/);
});

test('new tab target no longer offers the removed surface and defaults to home', () => {
	assert.match(
		read('fluxer_common/js/fluxer-desktop-ipc/src/DesktopTabsContract.ts'),
		/DESKTOP_TABS_NEW_TAB_TARGETS = Object\.freeze\(\['home', 'duplicate'\] as const\)/,
	);
	assert.match(read('fluxer_app/src/features/desktop_tabs/model/TabStripModel.ts'), /newTabTarget: NewTabTarget = 'home'/);
	assert.match(read('fluxer_app/src/features/desktop_tabs/state/GlobalTabsClient.ts'), /newTabTarget: NewTabTarget = 'home'/);
	// A stored legacy target is normalized instead of leaving a dead value.
	assert.match(
		read('fluxer_app/src/features/desktop_tabs/state/LocationTabs.ts'),
		/if \(!isDesktopTabsNewTabTarget\(LocationTabs\.newTabTarget\)\) LocationTabs\.setNewTabTarget\('home'\)/,
	);
});

test('other-accounts inbox is preserved without the removed surface', () => {
	const helpers = read('fluxer_app/src/features/messaging/components/popouts/inbox/OtherAccountsInboxHelpers.tsx');
	assert.match(helpers, /export async function switchToOtherAccount/);
	assert.match(helpers, /export const OtherAccountAvatar/);
	assert.match(helpers, /export function accountChannelTitle/);
	assert.match(
		read('fluxer_app/src/features/messaging/components/popouts/inbox/OtherAccountsInboxSection.tsx'),
		/from '@app\/features\/messaging\/components\/popouts\/inbox\/OtherAccountsInboxHelpers'/,
	);
	// Tabs activity answering (unread/mentions for other accounts) remains,
	// without the removed ranking/candidate machinery.
	const answer = read('fluxer_app/src/features/desktop_tabs/state/TabsActivityAnswer.ts');
	assert.match(answer, /export async function answerTabsActivity/);
	assert.doesNotMatch(answer, /CandidateBuilder|ResultGenerators|ResultTypes/);
	assert.match(read('fluxer_app/src/features/desktop_tabs/state/DesktopTabsCommands.ts'), /bridge\.onSearch\(answerTabsActivity\)/);
});
