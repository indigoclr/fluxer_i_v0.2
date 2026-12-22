// SPDX-License-Identifier: AGPL-3.0-or-later
// build35 NG (io実機): Discord connected と「接続できません」が
// 22:59〜23:02Z に交互反復（接続4・エラー4）、受信停止/受信ループ、
// VC移動で自分音声が乗らず入り直すと直る。
// 実コードで特定した原因:
//  1. maybeStartVoiceWs が pendingSessionId を消費せず残したため、
//     接続後の重複 VOICE_SERVER_UPDATE が健全なトランスポートを
//     破壊して再接続し、失敗と成功が交互に繰り返された。
//  2. 旧 voice WS / UDP ソケットの message/error に同一性ガードが
//     なく、旧ソケットが現行 join を失敗させたり現行状態を
//     上書きした。openUdp は旧ソケットを閉じず漏らしていた。
//  3. 移動時、VOICE_SERVER_UPDATE が先着すると旧 channelId のまま
//     消費され DAVE が旧チャンネルで再初期化され、後着の移動
//     イベントが新しい接続を殺して TX が死んだ（入り直すと直る）。
//  4. renderer は transient error で Master OUT 購読を止め、main が
//     自動再接続しても送信端が復旧しなかった。
//  5. ensureGateway / join に単一飛行がなく、二重 gateway セッション
//     と joinResolve 上書きで孤児 Promise が生まれた。
// 修正は世代管理（voiceGeneration / joinGeneration）・重複 server
// update の無視・両半分の消費・ソケット同一性ガード・移動時の
// TX/RX 再構築・受信タイマーの停止条件で固定する。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..', '..', '..');
const readRepo = (p) => readFileSync(join(repo, p), 'utf8');
const readHere = (p) => readFileSync(join(here, p), 'utf8');
const main = () => readRepo('fluxer_desktop/src/main/DiscordVoice.ts');

test('both join halves are consumed; duplicate server update cannot restart a healthy transport', () => {
	const m = main();
	assert.match(m, /this\.pendingServer = null;\s*\n\s*this\.pendingSessionId = null;/);
	assert.match(m, /serverKey === this\.activeServerKey/);
	// Connected-state session echo must not re-arm maybeStartVoiceWs.
	assert.match(m, /else if \(this\.phase === 'joining' && typeof d\.session_id === 'string'/);
	// Server update outside joining/connected is ignored.
	assert.match(m, /if \(this\.phase !== 'joining'\) return;/);
});

test('generation management: superseded joins/moves cannot stamp error or resurrect', () => {
	const m = main();
	assert.match(m, /private voiceGeneration = 0;/);
	assert.match(m, /const generation = \+\+this\.voiceGeneration;/);
	assert.match(m, /if \(generation === this\.voiceGeneration\) \{\s*\n\s*this\.phase = 'error';/);
	assert.match(m, /private armMoveRecovery\(generation: number, channelId: string\)/);
	assert.match(m, /if \(this\.voiceWs\) return; \/\/ handshake in flight/);
	// leave/disconnect cancel the pending join under a new generation.
	assert.match(m, /async leave\(\)[\s\S]*?this\.voiceGeneration\+\+;/);
});

test('single-flight gateway and join; idempotent re-join of the joined channel', () => {
	const m = main();
	assert.match(m, /if \(this\.gatewayPromise\) return this\.gatewayPromise;/);
	assert.match(m, /this\.phase === 'connected' && this\.joinTargetKey === targetKey/);
	assert.match(m, /this\.phase === 'joining' && this\.joinPromise && this\.joinTargetKey === targetKey/);
	const voice = readHere('discordVoice.ts');
	assert.match(voice, /if \(joinInFlight\?\.key === key\) return joinInFlight\.promise;/);
	assert.match(voice, /if \(generation === joinGeneration\) \{/);
	const mode = readHere('DiscordMode.tsx');
	assert.match(mode, /currentVoice\.phase === 'joining' && currentVoice\.channelId === c\.id/);
});

test('stale sockets are identity-guarded and old UDP is closed', () => {
	const m = main();
	assert.match(m, /if \(this\.gateway !== ws\) return; \/\/ stale gateway session/);
	assert.match(m, /if \(this\.voiceWs !== ws\) return; \/\/ stale voice socket/);
	assert.match(m, /if \(this\.voiceWs !== ws\) return; \/\/ stale socket must not fail the current join/);
	assert.match(m, /if \(this\.udp !== socket\) return; \/\/ stale UDP socket \(pre-move\)/);
	// Select Protocol exactly once; Ready / Session Description once.
	assert.match(m, /if \(this\.selectProtocolSent\) return;/);
	assert.match(m, /if \(this\.readyHandled\) break;/);
	assert.match(m, /if \(this\.phase !== 'joining'\) break;/);
});

test('move rebuilds TX/RX: fresh seq/nonce/encoder, DAVE for the new channel', () => {
	const m = main();
	assert.match(m, /this\.pendingSessionId = this\.selfVoiceSessionId;/);
	assert.match(m, /this\.nonceCounter = 0;/);
	assert.match(m, /this\.encoder\.delete\(\);\s*\n\s*this\.encoder = null;/);
	// Renderer audio ends restart on main-driven reconnect (move /
	// migration) instead of staying unsubscribed after transient error.
	const voice = readHere('discordVoice.ts');
	assert.match(voice, /else void startAudioEnds\(\)\.catch\(\(\) => \{\}\);/);
});

test('receive loop stop conditions: stale PLC timer and stale PCM are dropped', () => {
	const m = main();
	assert.match(m, /if \(generation !== this\.voiceGeneration \|\| this\.phase !== 'connected'\) return;/);
	const voice = readHere('discordVoice.ts');
	assert.match(voice, /if \(current\.phase !== 'connected' && current\.phase !== 'joining'\) return;/);
});
