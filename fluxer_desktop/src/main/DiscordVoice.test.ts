// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomBytes} from 'node:crypto';
import {
	buildIpDiscoveryPacket,
	buildRtpHeader,
	decryptTransport,
	encryptTransport,
	parseIpDiscoveryResponse,
	buildPlcPcm,
	parseRtpPacket,
	pickTransportMode,
	RtpReorderBuffer,
	rtpSeqDiff,
} from '@electron/main/DiscordVoice';
import {describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({ipcMain: {handle: vi.fn(), on: vi.fn()}}));

describe('Discord voice protocol helpers', () => {
	it('builds and parses UDP IP discovery', () => {
		const request = buildIpDiscoveryPacket(4242);
		expect(request.length).toBe(74);
		expect(request.readUInt16BE(0)).toBe(1);
		expect(request.readUInt16BE(2)).toBe(70);
		expect(request.readUInt32BE(4)).toBe(4242);
		const response = Buffer.alloc(74);
		response.writeUInt16BE(2, 0);
		response.write('203.0.113.7', 8, 'utf8');
		response.writeUInt16BE(50000, 72);
		expect(parseIpDiscoveryResponse(response)).toEqual({address: '203.0.113.7', port: 50000});
		expect(parseIpDiscoveryResponse(Buffer.alloc(10))).toBeNull();
	});

	it('round-trips aead_aes256_gcm_rtpsize transport encryption', () => {
		const key = randomBytes(32);
		const header = buildRtpHeader(7, 9600, 4242);
		const payload = Buffer.from([0x78, 0x01, 0x02, 0x03, 0x04]);
		const packet = encryptTransport(header, payload, key, 99);
		const parsed = parseRtpPacket(packet);
		expect(parsed?.seq).toBe(7);
		expect(parsed?.timestamp).toBe(9600);
		expect(parsed?.ssrc).toBe(4242);
		expect(decryptTransport(parsed!.header, parsed!.payload, key)).toEqual(payload);
		// Wrong key / tampered header must fail closed.
		expect(decryptTransport(parsed!.header, parsed!.payload, randomBytes(32))).toBeNull();
		const tampered = Buffer.from(parsed!.header);
		tampered[2] ^= 0xff;
		expect(decryptTransport(tampered, parsed!.payload, key)).toBeNull();
	});

	it('parses RTP with CSRC and extension', () => {
		const buf = Buffer.alloc(12 + 4 + 8 + 3);
		buf[0] = 0x91; // v2, extension, 1 CSRC
		buf[1] = 0x78;
		buf.writeUInt16BE(3, 2);
		buf.writeUInt32BE(7777, 8);
		buf.writeUInt16BE(1, 18); // extension length: 1 word
		buf.fill(0xaa, 24);
		const parsed = parseRtpPacket(buf);
		expect(parsed?.ssrc).toBe(7777);
		expect(parsed?.header.length).toBe(24);
		expect(parsed?.payload.length).toBe(3);
		expect(parseRtpPacket(Buffer.alloc(4))).toBeNull();
	});

	it('picks only supported transport modes', () => {
		expect(pickTransportMode(['aead_xchacha20_poly1305_rtpsize', 'aead_aes256_gcm_rtpsize'])).toBe(
			'aead_aes256_gcm_rtpsize',
		);
		expect(pickTransportMode(['xsalsa20_poly1305'])).toBeNull();
	});
});

describe('RTP receive reorder / PLC', () => {
	const seqs = (actions: Array<{type: string; seq: number}>) => actions.map((a) => `${a.type}:${a.seq}`);

	it('reorders out-of-order packets and drops duplicates/late', () => {
		const buf = new RtpReorderBuffer<string>();
		expect(seqs(buf.push(10, 'a', 0))).toEqual(['packet:10']);
		expect(buf.push(12, 'c', 20)).toEqual([]); // gap at 11, held
		expect(seqs(buf.push(11, 'b', 25))).toEqual(['packet:11', 'packet:12']);
		expect(buf.push(11, 'b-again', 30)).toEqual([]); // duplicate/late
		expect(buf.push(12, 'c-again', 30)).toEqual([]);
		expect(buf.droppedLateOrDuplicate).toBe(2);
	});

	it('declares a gap lost after the reorder wait and conceals with PLC', () => {
		const buf = new RtpReorderBuffer<string>();
		buf.push(10, 'a', 0);
		buf.push(13, 'd', 20); // 11,12 missing
		expect(buf.flushExpired(50)).toEqual([]); // wait not expired
		expect(seqs(buf.flushExpired(100))).toEqual(['plc:11', 'plc:12', 'packet:13']);
		expect(buf.declaredLost).toBe(2);
		expect(buf.hasGap).toBe(false);
	});

	it('caps PLC per gap and jumps long gaps instead of fabricating audio', () => {
		const buf = new RtpReorderBuffer<string>();
		buf.push(0, 'a', 0);
		buf.push(20, 'u', 20); // 19 missing, within pending cap
		const actions = buf.flushExpired(200);
		expect(actions.filter((a) => a.type === 'plc')).toHaveLength(5);
		expect(seqs(actions).at(-1)).toBe('packet:20');
		const buf2 = new RtpReorderBuffer<string>();
		buf2.push(0, 'a', 0);
		expect(seqs(buf2.push(1000, 'restart', 20))).toEqual(['packet:1000']);
	});

	it('handles 16-bit sequence wrap', () => {
		expect(rtpSeqDiff(0, 65535)).toBe(1);
		expect(rtpSeqDiff(65535, 0)).toBe(-1);
		const buf = new RtpReorderBuffer<string>();
		expect(seqs(buf.push(65535, 'a', 0))).toEqual(['packet:65535']);
		expect(buf.push(1, 'c', 20)).toEqual([]);
		expect(seqs(buf.push(0, 'b', 25))).toEqual(['packet:0', 'packet:1']);
	});

	it('builds faded PLC PCM and silence when nothing to repeat', () => {
		const last = Buffer.alloc(960 * 2 * 2);
		last.writeInt16LE(10000, 0);
		const plc = buildPlcPcm(last, 0);
		expect(plc.length).toBe(960 * 2 * 2);
		expect(plc.readInt16LE(0)).toBe(7000);
		expect(buildPlcPcm(last, 1).readInt16LE(0)).toBe(4900);
		expect(buildPlcPcm(null, 0).every((b) => b === 0)).toBe(true);
	});
});
