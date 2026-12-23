// SPDX-License-Identifier: AGPL-3.0-or-later

export const USER_VOLUME_MIN_PERCENT: number;
export const USER_VOLUME_MAX_PERCENT: number;
export const USER_VOLUME_DEFAULT_PERCENT: number;

export function clampUserVolumePercent(value: number): number;
export function userVolumePercentToGain(percent: number): number;
export function sanitizeUserVolumes(raw: unknown): Record<string, number>;
export function userVolumeOf(volumes: Record<string, number> | null | undefined, userId: string): number;
export function applyUserVolume(
	volumes: Record<string, number> | null | undefined,
	userId: string,
	percent: number,
): Record<string, number>;

export const SPEAKER_MUTE_LABEL: string;
export const SPEAKER_MUTE_EXPLANATION: string;
export function selfSpeakerMuteButtonLabel(selfDeaf: boolean): string;
export function speakerMuteBadgeLabel(member: {deaf?: boolean; selfDeaf?: boolean} | null | undefined): string;
export function serverSpeakerMuteMenuLabel(serverDeaf: boolean): string;

export const ASIO_SOURCE_PREFIX: string;
export function asioSourceOf(driverId: string): string | null;
export function parseAsioSource(source: string): string | null;

export interface AsioDriverEntry {
	id: string;
	name: string;
}

export function sanitizeAsioDrivers(raw: unknown): Array<AsioDriverEntry>;

export interface AsioSupportAssessment {
	state: 'available' | 'unavailable' | 'unsupported';
	drivers: Array<AsioDriverEntry>;
	reason: string | null;
}

export function assessAsioSupport(env: {
	platform: string;
	nativeBridge: boolean;
	drivers?: unknown;
}): AsioSupportAssessment;

export const ASIO_SIGNAL_THRESHOLD_DBFS: number;
export const ASIO_STALL_MS: number;

export type AsioSignalState =
	| 'idle'
	| 'waiting'
	| 'connecting'
	| 'no-frames'
	| 'stalled'
	| 'silent'
	| 'silent-unstable'
	| 'signal'
	| 'signal-unstable'
	| 'error';

export interface AsioSignalAssessment {
	state: AsioSignalState;
	label: string;
	unstable: boolean;
	instability: Array<string>;
	detail: string;
}

export interface AsioStatusSnapshot {
	phase: 'idle' | 'waiting' | 'connecting' | 'connected' | 'error';
	driverId: string | null;
	driverName: string | null;
	sessionId: number | null;
	inputChannels: number | null;
	inputChannelNames: Array<string>;
	bufferSize: number | null;
	nativeSampleRate: number | null;
	framesReceived: number;
	samplesReceived: number;
	lastFrameAgeMs: number | null;
	connectedForMs: number | null;
	recentPeakDbfs: number;
	peakDbfs: number;
	stallCount: number;
	resyncCount: number;
	invalidFrameCount: number;
	nativeBufferSwitchCount: number | null;
	nativeFramesReceived: number | null;
	nativeDroppedFrames: number | null;
	nativeRunning: boolean | null;
	error: string | null;
	signal: AsioSignalAssessment;
}

export function classifyAsioSignal(input: {
	phase?: string;
	framesReceived?: number;
	lastFrameAgeMs?: number | null;
	connectedForMs?: number | null;
	recentPeakDbfs?: number;
	nativeDroppedFrames?: number | null;
	resyncCount?: number;
	stallCount?: number;
	error?: string | null;
}): AsioSignalAssessment;

export function formatAsioStatus(
	status: Partial<AsioStatusSnapshot> & {phase: AsioStatusSnapshot['phase']},
): string;

export function asioContentionGuidance(text: string | null | undefined): string | null;
export const ASIO_STALL_CONTENTION_HINT: string;
