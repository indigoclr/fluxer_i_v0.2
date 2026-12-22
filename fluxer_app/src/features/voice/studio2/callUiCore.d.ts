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
