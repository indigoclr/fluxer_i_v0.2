// SPDX-License-Identifier: AGPL-3.0-or-later

export interface AsioDriverInfo {
	/** Driver CLSID string from HKLM\SOFTWARE\ASIO, e.g. "{...}". */
	id: string;
	name: string;
	description?: string | null;
}

export interface AsioStartResult {
	sessionId: number;
	driverName: string;
	/** Total input channels the driver exposes; the first two are captured. */
	inputChannels: number;
	inputChannelNames: Array<string>;
	bufferSize: number;
	/** Always 48000: drainSamples resamples from nativeSampleRate. */
	sampleRate: 48000;
	nativeSampleRate: number;
}

export interface AsioStats {
	sessionId: number;
	running: boolean;
	bufferSwitchCount: number;
	framesReceived: number;
	droppedFrames: number;
	nativeSampleRate: number;
	resetRequested: boolean;
}

export declare function isSupported(): boolean;

/** Empty on non-Windows; never throws for a missing ASIO registry key. */
export declare function listDrivers(): Array<AsioDriverInfo>;

/**
 * Start capturing the first two input channels of the driver with the
 * given CLSID. One session at a time. Throws with a stage= reason on
 * failure, and an explicit unsupported error on non-Windows.
 */
export declare function startCapture(clsid: string): AsioStartResult;

/**
 * Interleaved stereo Float32LE at 48 kHz, up to maxFrames frames.
 * Empty buffer when no audio has arrived yet.
 */
export declare function drainSamples(sessionId: number, maxFrames: number): Buffer;

export declare function getStats(sessionId: number): AsioStats;

export declare function stopCapture(sessionId: number): boolean;

export declare const loadError: Error | null;
