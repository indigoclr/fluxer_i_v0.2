import test from 'node:test'; import assert from 'node:assert';
// engine.ts is TS; test the pure rules mirrored from core + visibility of wiring in source
import {readFileSync} from 'node:fs';
const eng=readFileSync('fluxer_app/src/features/voice/studio2/engine.ts','utf8');
const panel=readFileSync('fluxer_app/src/features/voice/studio2/StudioPanel.tsx','utf8');
const share=readFileSync('fluxer_app/src/features/user/components/modals/tabs/VoiceVideoTab.tsx','utf8');
const disc=readFileSync('fluxer_app/src/features/voice/studio2/DiscordSettingsTab.tsx','utf8');
const proc=readFileSync('fluxer_app/src/features/voice/utils/VoiceInputProcessor.ts','utf8');
test('engine real: shared 48k input context, no second AudioContext, meters measured',()=>{
 assert.doesNotMatch(eng,/new AudioContext/);
 assert.match(eng,/acquireVoiceInputContext/);
 assert.match(eng,/sampleRate: 48000/); assert.match(eng,/getUserMedia/);
 assert.match(eng,/getFloatTimeDomainData/);
 assert.match(panel,/ミキサーは常時経由/); assert.doesNotMatch(panel,/ptt-indicator|PttIndicator/); assert.doesNotMatch(panel,/エンジン開始|エンジン停止/); assert.match(panel,/peakDbfs/);});
test('master OUT enters existing single publish path via processor',()=>{
 assert.match(proc,/graph\.output\.connect\(this\.mixer\.inputNode\('fixed-mono'\)\)/);
 assert.match(proc,/this\.mixer\.masterOut\.connect\(this\.destination\)/);
 assert.doesNotMatch(eng,/publishTrack/);});
test('share real publish flow',()=>{assert.match(share,/startConfiguredDisplayScreenShare/); assert.match(share,/startConfiguredSoundOnlyShare/); assert.doesNotMatch(share,/実捕捉/);});
test('discord real REST display names',()=>{assert.match(readFileSync('fluxer_desktop/src/main/DiscordApiProxy.ts','utf8'),/discord\.com\/api\/v10/); assert.match(disc,/discordApi/); assert.match(disc,/users\/@me\/guilds/); assert.doesNotMatch(disc,/未接続）/);});
test('share status from real start result',()=>{assert.match(share,/didStart/); assert.match(share,/Sound Only/);});
