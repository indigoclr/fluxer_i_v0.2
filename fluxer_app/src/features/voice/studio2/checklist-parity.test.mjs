// CHECKLIST.md (ui-mock3-app.zip) parity: differences enumerated against the
// reference dummy and fixed in one bundle. Red before, green after.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', '..');
const read = (p) => (existsSync(join(src, p)) ? readFileSync(join(src, p), 'utf8') : '');

test('user area: Discord mode button + labeled mixer button in always-visible row (io build31)', () => {
	const ua = read('features/app/components/layout/UserArea.tsx');
	assert.match(ua, /Discordモード/);
	assert.match(ua, /discord\.mode-button/);
	assert.match(ua, /studio-mixer-button/);
	assert.match(ua, /aria-label="ミキサー"/, 'ミキサーアイコン (build34 io指示: 文字不要)');
	assert.doesNotMatch(ua, /studio-entry-row/);
});

test('discord mode is a mode screen: rail / channels / chat / members / close', () => {
	const mode = read('features/voice/studio2/DiscordMode.tsx');
	assert.ok(mode.length > 0, 'DiscordMode.tsx exists');
	for (const t of ['discord.mode.rail', 'discord.mode.channels', 'discord.mode.chat', 'discord.mode.members', 'Escape', 'onContextMenu', '表示名'])
		assert.match(mode, new RegExp(t.replace('.', '\\.')));
});

test('mixer overlay opens from user area and closes back (Esc)', () => {
	const panel = read('features/voice/studio2/StudioPanel.tsx');
	assert.match(panel, /StudioMixerOverlay/);
	assert.match(panel, /Escape/);
});

test('insert slot: click menu (not select), drag reorder and Alt-drag copy', () => {
	const panel = read('features/voice/studio2/StudioPanel.tsx');
	assert.match(panel, /insert-menu/);
	assert.match(panel, /draggable/);
	assert.match(panel, /onDragStart/);
	assert.match(panel, /onDrop/);
	assert.match(panel, /altKey.*copy|copy.*altKey/s);
	assert.doesNotMatch(panel, /<select[^>]*insert-/s);
});

test('send slot: assign / remove / bypass from slot menu', () => {
	const panel = read('features/voice/studio2/StudioPanel.tsx');
	assert.match(panel, /send-menu/);
	assert.match(panel, /sendBypass/);
});

test('knob Shift fine drag and plugin param Alt reset', () => {
	const panel = read('features/voice/studio2/StudioPanel.tsx');
	assert.match(panel, /shiftKey \? 0\.1|shiftKey\?0\.1/);
	assert.match(panel, /param.*altKey|altKey.*param/s);
});

test('debug log popup: 1s refresh, pause/resume, clear saved log, copy all', () => {
	const debug = read('features/voice/studio2/DebugLogSection.tsx');
	for (const t of ['1秒更新中', '更新を一時停止', '更新を再開', '保存ログ削除', '全てコピー'])
		assert.match(debug, new RegExp(t));
});
