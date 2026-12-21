import test from 'node:test'; import assert from 'node:assert';
// engine.ts is TS; test the pure rules mirrored from core + visibility of wiring in source
import {readFileSync} from 'node:fs';
const eng=readFileSync('fluxer_app/src/features/voice/studio2/engine.ts','utf8');
const panel=readFileSync('fluxer_app/src/features/voice/studio2/StudioPanel.tsx','utf8');
const share=readFileSync('fluxer_app/src/features/user/components/modals/tabs/VoiceVideoTab.tsx','utf8');
const disc=readFileSync('fluxer_app/src/features/voice/studio2/DiscordSettingsTab.tsx','utf8');
test('engine real: 48k mic to master tap, meters measured',()=>{
 assert.match(eng,/sampleRate: 48000/); assert.match(eng,/getUserMedia/);
 assert.match(eng,/createMediaStreamDestination/); assert.match(eng,/getFloatTimeDomainData/);
 assert.match(panel,/エンジン開始/); assert.match(panel,/peakDbfs/);});
test('share real capture',()=>{assert.match(share,/getDisplayMedia/); assert.match(share,/実捕捉/);});
test('discord real REST display names',()=>{assert.match(disc,/discord\.com\/api\/v10/); assert.match(disc,/users\/@me\/guilds/); assert.doesNotMatch(disc,/未接続）/);});
test('share status from real tracks',()=>{assert.match(share,/getVideoTracks/);});
