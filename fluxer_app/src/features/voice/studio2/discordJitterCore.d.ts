// SPDX-License-Identifier: AGPL-3.0-or-later

export const JITTER_INITIAL_TARGET_S: number;
export const JITTER_MAX_TARGET_S: number;
export const JITTER_MIN_TARGET_S: number;
export const JITTER_RESYNC_AHEAD_S: number;

export interface JitterScheduleDecision {
	startS: number;
	rate: number;
	resync: boolean;
	rebuffered: boolean;
}

export interface JitterScheduler {
	readonly targetS: number;
	readonly underruns: number;
	reset(): void;
	invalidate(): void;
	schedule(nowS: number, durationS: number): JitterScheduleDecision;
}

export function createJitterScheduler(): JitterScheduler;
