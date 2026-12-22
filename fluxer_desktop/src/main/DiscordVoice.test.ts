// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomBytes} from 'node:crypto';
import {
	buildIpDiscoveryPacket,
	buildRtpHeader,
	decryptTransport,
	encryptTransport,
	parseIpDiscoveryResponse,
	parseRtpPacket,
	pickTransportMode,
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
