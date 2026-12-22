// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Adaptive jitter-buffer scheduler for Discord receive playback.
//
// Root cause of constant receive choppiness (build34): each 20ms PCM
// frame was scheduled at max(now + 0.02, nextTime). Any arrival jitter
// over 20ms (UDP, main-process decode, IPC) therefore inserted an
// audible silence gap and shifted the phase, on essentially every
// late frame. A voice receive path needs a cushion: buffer several
// frames before starting a talk spurt, schedule contiguously from
// that cushion, grow the cushion when it still underruns, and let it
// decay back when the path is clean so latency does not stay high.
//
// Pure logic (no AudioContext) so it is unit-tested in
// add40-discord-receive-jitter.test.mjs; discordVoice.ts owns the
// actual AudioBufferSourceNodes.

export const JITTER_INITIAL_TARGET_S = 0.12; // 6 x 20ms frames
export const JITTER_MAX_TARGET_S = 0.3;
export const JITTER_MIN_TARGET_S = 0.06;
export const JITTER_RESYNC_AHEAD_S = 0.5;
const UNDERRUN_GROWTH_S = 0.04;
const DECAY_EVERY_FRAMES = 250; // ~5s of clean contiguous audio
const DECAY_STEP_S = 0.01;
const LONG_SILENCE_S = 2;
// Gentle clock-drift drain: when queued audio runs well ahead of the
// target (sender clock faster than AudioContext clock, or a burst
// after a stall), play marginally faster instead of letting latency
// grow until a hard resync jump is forced.
const DRIFT_EXCESS_S = 0.1;
const DRIFT_MAX_RATE = 1.03;

export function createJitterScheduler() {
	let nextTime = null; // end time of last scheduled frame
	let targetS = JITTER_INITIAL_TARGET_S;
	let lastArrivalS = null;
	let cleanFrames = 0;
	let underruns = 0;

	return {
		get targetS() {
			return targetS;
		},
		get underruns() {
			return underruns;
		},
		// Playback was intentionally paused (self-deaf): forget the
		// timeline so resuming rebuffers cleanly, but keep the learned
		// cushion depth for this path.
		invalidate() {
			nextTime = null;
			lastArrivalS = null;
			cleanFrames = 0;
		},
		reset() {
			nextTime = null;
			targetS = JITTER_INITIAL_TARGET_S;
			lastArrivalS = null;
			cleanFrames = 0;
			underruns = 0;
		},
		/**
		 * Decide where a frame arriving at `nowS` (AudioContext time)
		 * with duration `durationS` should start.
		 * Returns {startS, rate, resync, rebuffered}.
		 * resync=true means the caller must cancel already-queued
		 * sources for this user before starting this frame.
		 */
		schedule(nowS, durationS) {
			const longSilence = lastArrivalS !== null && nowS - lastArrivalS > LONG_SILENCE_S;
			lastArrivalS = nowS;
			if (longSilence) {
				// New talk spurt after a real pause: decay the learned
				// cushion halfway back toward the initial target; the
				// old queue is long finished, so this is not an underrun.
				targetS = Math.max(JITTER_INITIAL_TARGET_S, targetS - (targetS - JITTER_INITIAL_TARGET_S) / 2);
				nextTime = null;
				cleanFrames = 0;
			}
			if (nextTime === null || nextTime <= nowS) {
				// Start of spurt, or the cushion drained completely
				// (underrun): rebuffer a full cushion instead of
				// restarting 20ms out and chopping on the next jitter.
				const underrun = nextTime !== null;
				if (underrun) {
					underruns++;
					targetS = Math.min(JITTER_MAX_TARGET_S, targetS + UNDERRUN_GROWTH_S);
				}
				cleanFrames = 0;
				const startS = nowS + targetS;
				nextTime = startS + durationS;
				return {startS, rate: 1, resync: false, rebuffered: true};
			}
			const aheadS = nextTime - nowS;
			if (aheadS > JITTER_RESYNC_AHEAD_S) {
				// Queue is far beyond any sane cushion (long stall then
				// burst, clock jump): drop the stale queue rather than
				// playing seconds-old audio.
				const startS = nowS + targetS;
				nextTime = startS + durationS;
				cleanFrames = 0;
				return {startS, rate: 1, resync: true, rebuffered: true};
			}
			const excessS = aheadS - targetS;
			const rate = excessS > DRIFT_EXCESS_S ? Math.min(DRIFT_MAX_RATE, 1 + excessS / 10) : 1;
			const startS = nextTime;
			nextTime = startS + durationS / rate;
			cleanFrames++;
			if (cleanFrames >= DECAY_EVERY_FRAMES) {
				cleanFrames = 0;
				targetS = Math.max(JITTER_MIN_TARGET_S, targetS - DECAY_STEP_S);
				// Never decay below the initial target on a path that
				// has already proven it underruns at that depth.
				if (underruns > 0) targetS = Math.max(JITTER_INITIAL_TARGET_S, targetS);
			}
			return {startS, rate, resync: false, rebuffered: false};
		},
	};
}
