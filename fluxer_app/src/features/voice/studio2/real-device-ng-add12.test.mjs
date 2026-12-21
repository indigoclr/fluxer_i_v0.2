// Debug consolidation: exactly one entry (settings audio panel), no duplicate
// debug displays or separate diagnostics-copy entries elsewhere.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', '..');
const read = (p) => readFileSync(join(src, p), 'utf8');

test('sole entry is the settings debug-log section', () => {
	const tab = read('features/user/components/modals/tabs/VoiceVideoTab.tsx');
	assert.match(tab, /DebugLogSection/);
	assert.match(tab, /title="開発用デバッグログ"/);
	const registry = read('features/user/components/settings_utils/section_registry/VoiceVideoSections.ts');
	assert.match(registry, /id: 'debug-log'/);
});

test('user area has no duplicate debug entry or popup', () => {
	const userArea = read('features/app/components/layout/UserArea.tsx');
	assert.doesNotMatch(userArea, /DebugLogPopup|debug-log-button|debugLogOpen/);
	assert.doesNotMatch(userArea, /開発用デバッグログ/);
	const section = read('features/voice/studio2/DebugLogSection.tsx');
	assert.doesNotMatch(section, /DebugLogPopup/);
});

test('no separate voice-diagnostics copy entries remain', () => {
	for (const p of [
		'features/app/components/floating/UserAreaPopout.tsx',
		'features/ui/action_menu/items/VoiceParticipantStreamMenuBuilder.tsx',
	]) {
		const text = read(p);
		assert.doesNotMatch(text, /copyVoiceDiagnostics|Copy voice diagnostics|COPY_STATS_JSON_DESCRIPTOR/, p);
	}
	assert.equal(existsSync(join(src, 'features/voice/commands/VoiceDiagnosticsCommands.ts')), false);
});

test('debug log aggregates levels, connection, errors, action log with copy-all and masking', () => {
	const section = read('features/voice/studio2/DebugLogSection.tsx');
	for (const t of ['入力', 'Master', '送信', '受信', '画面共有音声', '接続状態', 'エラー', 'ログイン後の行動ログ', '全てコピー', 'maskSecrets'])
		assert.match(section, new RegExp(t), t);
});
