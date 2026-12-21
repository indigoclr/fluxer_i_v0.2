// SPDX-License-Identifier: AGPL-3.0-or-later
// Deep inventory follow-up: display-vs-path gaps found by UI audit.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
const root = process.cwd();
const read = (p) => readFileSync(join(root, p), 'utf8');

test('mixer overlay does not block call/chat behind the sheet', () => {
  const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
  assert.match(panel, /mixer-overlay[\s\S]{0,400}pointerEvents: 'none'|pointerEvents: 'none'[\s\S]{0,400}mixer-overlay/);
  assert.match(panel, /pointerEvents: 'auto'/);
});

test('settings share controls use real publish flows, not capture-and-discard', () => {
  const tab = read('fluxer_app/src/features/user/components/modals/tabs/VoiceVideoTab.tsx');
  assert.match(tab, /startConfiguredSoundOnlyShare/);
  assert.match(tab, /startConfiguredDisplayScreenShare/);
  assert.doesNotMatch(tab, /実捕捉/);
});

test('mixer IN/OUT selection reaches engine routing', () => {
  const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
  assert.match(engine, /inputSource\?: string/);
  assert.match(engine, /outputDest\?: string/);
  assert.match(engine, /outputDest === 'Bus'/);
  assert.match(engine, /desiredInputSources/);
  assert.match(engine, /stopInputStream/);
});

test('plugin param edits update nodes without rebuilding inserts', () => {
  const engine = read('fluxer_app/src/features/voice/studio2/engine.ts');
  assert.match(engine, /insertParamUpdaters/);
  const refresh = engine.slice(engine.indexOf('refreshPluginParams(): void {'), engine.indexOf('private rebuildInserts'));
  assert.doesNotMatch(refresh, /rebuildInserts/);
});

test('saveTracks never erases saved VST state', () => {
  const panel = read('fluxer_app/src/features/voice/studio2/StudioPanel.tsx');
  assert.match(panel, /existingTracks/);
  assert.match(panel, /vstState: slot\.vstState \?\? existingSlot\?\.vstState/);
});

test('Discord chat polls, errors surface, reconnect exists, no fake menu entries', () => {
  const mode = read('fluxer_app/src/features/voice/studio2/DiscordMode.tsx');
  assert.match(mode, /setInterval/);
  assert.match(mode, /再接続/);
  assert.match(mode, /切断/);
  assert.doesNotMatch(mode, /label: 'チャンネル管理'|label: 'モデレーション'/);
  assert.match(mode, /履歴取得失敗|送信失敗/);
});
