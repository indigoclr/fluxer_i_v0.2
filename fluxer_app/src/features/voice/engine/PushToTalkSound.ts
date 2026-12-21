// SPDX-License-Identifier: AGPL-3.0-or-later

import VoiceSettings from '@app/features/voice/state/VoiceSettings';

// Single PTT SE player. Root cause of "PTT works but no on/off sound in
// call": tones existed only on the profile button and the mixer-panel
// indicator, never on the keybind (right Ctrl) path used in call, and
// each tone spun up a fresh AudioContext on the default output.
// This shared context is resumed on every play and routed to the
// selected output device only; it never enters the transmit graph.
let sharedContext: AudioContext | null = null;
let lastSinkId: string | null = null;

function ensureContext(): AudioContext | null {
	if (typeof window === 'undefined' || typeof window.AudioContext === 'undefined') return null;
	if (!sharedContext || sharedContext.state === 'closed') {
		try {
			sharedContext = new window.AudioContext({latencyHint: 'interactive'});
			lastSinkId = null;
		} catch {
			return null;
		}
	}
	if (sharedContext.state === 'suspended') {
		void sharedContext.resume().catch(() => undefined);
	}
	return sharedContext;
}

function applySelectedOutput(ctx: AudioContext): void {
	const deviceId = VoiceSettings.getOutputDeviceId();
	const sinkId = !deviceId || deviceId === 'default' ? '' : deviceId;
	if (sinkId === lastSinkId) return;
	const sinkable = ctx as AudioContext & {setSinkId?: (sinkId: string) => Promise<void>};
	if (typeof sinkable.setSinkId !== 'function') return;
	const previous = lastSinkId;
	lastSinkId = sinkId;
	void sinkable.setSinkId(sinkId).catch(() => {
		lastSinkId = previous;
	});
}

export function playPushToTalkTone(held: boolean): void {
	try {
		const ctx = ensureContext();
		if (!ctx) return;
		applySelectedOutput(ctx);
		const osc = ctx.createOscillator();
		const gain = ctx.createGain();
		osc.frequency.value = held ? 880 : 660;
		gain.gain.setValueAtTime(0.05, ctx.currentTime);
		gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.08);
		osc.connect(gain).connect(ctx.destination);
		osc.start();
		osc.stop(ctx.currentTime + 0.08);
	} catch {
		// tone is best-effort; PTT itself must never depend on it
	}
}
