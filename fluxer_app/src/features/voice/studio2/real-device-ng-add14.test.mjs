// Complete portable: settings/data stay inside the app folder, survive
// folder move + restart, and nothing is written outside (registry,
// shortcuts, desktop entry, autostart, protocol handler).
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..', '..');
const readRoot = (p) => readFileSync(join(root, p), 'utf8');

test('packaging itself ships the .portable marker next to the exe', () => {
	const config = readRoot('fluxer_desktop/electron-builder.config.cjs');
	// afterPack must write the marker for the Windows dir target so any
	// packaging route (not only CI) yields a portable folder.
	assert.match(config, /electronPlatformName === 'win32'[\s\S]{0,400}\.portable/);
	const workflow = readRoot('.github/workflows/fluxer-i-build.yaml');
	assert.match(workflow, /win-unpacked\/\.portable/);
});

test('portable paths all resolve inside the folder, failures are loud', () => {
	const userData = readRoot('fluxer_desktop/src/common/UserDataPath.ts');
	for (const name of ['userData', 'sessionData', 'logs', 'crashDumps', 'temp']) {
		assert.match(userData, new RegExp(`setPath\\('${name}'`), name);
	}
	// No silent catch: a failed portable redirect must not leak data to
	// %APPDATA% unnoticed.
	assert.doesNotMatch(userData, /\} catch \{\}/);
	// Early callers (shortcut repair runs before configure) still see
	// portable mode via lazy detection.
	assert.match(userData, /return portableMode \|\| detectPortableMode\(\);/);
});

test('no outside writes in portable mode', () => {
	for (const file of [
		'fluxer_desktop/src/main/WindowsShortcuts.ts',
		'fluxer_desktop/src/main/WindowsLegacyUninstallEntry.ts',
		'fluxer_desktop/src/main/WindowsVulkanLayerCleanup.ts',
		'fluxer_desktop/src/main/LinuxDesktopEntry.ts',
		'fluxer_desktop/src/main/Autostart.ts',
		'fluxer_desktop/src/main/DeepLinks.ts',
		'fluxer_desktop/src/main/JumpList.ts',
	]) {
		assert.match(readRoot(file), /isPortableMode\(\)/, file);
	}
	const linux = readRoot('fluxer_desktop/src/main/LinuxDesktopEntry.ts');
	assert.match(linux, /ensureLinuxDesktopEntry\(\): void \{\s*if \(process\.platform !== 'linux'\) return;\s*if \(isPortableMode\(\)\) return;/);
});

test('settings survive folder move and restart (path model)', () => {
	// Model of UserDataPath portable resolution: base = <exeDir>/data/fluxer.
	const resolveBase = (exeDir) => join(exeDir, 'data', 'fluxer');
	const work = mkdtempSync(join(tmpdir(), 'fluxer-portable-'));
	try {
		const before = join(work, 'before');
		mkdirSync(resolveBase(before), {recursive: true});
		writeFileSync(join(before, '.portable'), '');
		writeFileSync(join(resolveBase(before), 'settings.json'), '{"inputVolume":42}');
		// Move the whole folder, then "restart": resolve from the new exe dir.
		const after = join(work, 'after');
		renameSync(before, after);
		assert.equal(existsSync(join(after, '.portable')), true);
		assert.equal(readFileSync(join(resolveBase(after), 'settings.json'), 'utf8'), '{"inputVolume":42}');
	} finally {
		rmSync(work, {recursive: true, force: true});
	}
});
