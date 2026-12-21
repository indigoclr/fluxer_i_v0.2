// SPDX-License-Identifier: AGPL-3.0-or-later

import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import {clearDesktopSourceIntent, setDesktopSourceIntent} from '@app/features/voice/state/DesktopSourceIntent';
import {
	armNativeAudioForNextCapture,
	armNativeSystemAudioForNextCapture,
	disarmPendingNativeAudio,
} from '@app/features/voice/utils/NativeAudioCaptureBridge';

// App / system audio capture for audio-only consumers (mixer extra-stereo
// track, sound-only share). A bare getDisplayMedia({audio: true}) can
// never work on desktop: the main process returns {video} only, the
// picker hook cancels requests with no DesktopSourceIntent, and the
// audio track exists only when NativeAudioCaptureBridge was armed first
// so its patched getDisplayMedia substitutes the native capture track.
// Every audio-only capture therefore goes through here: arm -> intent ->
// getDisplayMedia, exactly like the screen-share start flow.
//
// The returned stream's video track must stay alive (disabled, not
// stopped): the bridge patches video-track stop / ended to clean up the
// native audio capture, so stopping the video would kill the audio.
// Callers stop all tracks only when the audio itself is done.

async function captureWithArmedNativeAudio(sourceId: string, armed: boolean): Promise<MediaStream> {
	if (!armed) {
		disarmPendingNativeAudio();
		throw new Error('アプリ音声キャプチャを開始できませんでした');
	}
	setDesktopSourceIntent({sourceId, includeAudio: false});
	try {
		const stream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: true});
		if (stream.getAudioTracks().length === 0) {
			for (const track of stream.getTracks()) track.stop();
			throw new Error('共有音声トラックがありません（音声共有を有効にして選択してください）');
		}
		for (const track of stream.getVideoTracks()) {
			track.enabled = false;
		}
		return stream;
	} catch (error) {
		disarmPendingNativeAudio();
		throw error;
	} finally {
		clearDesktopSourceIntent();
	}
}

async function firstDesktopSourceId(kind: 'window' | 'screen'): Promise<string | null> {
	const api = getElectronAPI();
	if (!api?.getDesktopSources) return null;
	const sources = await api.getDesktopSources(['window', 'screen']);
	return sources.find((source) => source.id.startsWith(`${kind}:`))?.id ?? null;
}

// Per-app (window) audio. sourceId is a desktopCapturer window id chosen
// on a selection screen; without one (web) the browser picker is the
// selection screen. A screen id falls back to system loopback.
export async function captureAppAudioStream(sourceId?: string | null): Promise<MediaStream> {
	const api = getElectronAPI();
	if (!api) {
		const stream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: true});
		if (stream.getAudioTracks().length === 0) {
			for (const track of stream.getTracks()) track.stop();
			throw new Error('共有音声トラックがありません（音声共有を有効にして選択してください）');
		}
		for (const track of stream.getVideoTracks()) {
			track.enabled = false;
		}
		return stream;
	}
	const resolvedSourceId = sourceId ?? (await firstDesktopSourceId('window'));
	if (!resolvedSourceId) {
		throw new Error('アプリ音声の選択対象がありません（アプリを開いてから選択してください）');
	}
	if (resolvedSourceId.startsWith('screen:')) {
		return captureSystemAudioStream(resolvedSourceId);
	}
	const armed = await armNativeAudioForNextCapture(resolvedSourceId);
	return captureWithArmedNativeAudio(resolvedSourceId, armed);
}

// System / separate-output loopback audio. The display source only
// satisfies the display-media request; the armed native capture is the
// actual audio. endpointIds (Windows WASAPI playback endpoints) narrow
// the loopback to the selected output device(s) when known.
export async function captureSystemAudioStream(
	sourceId?: string | null,
	endpointIds?: Array<string>,
): Promise<MediaStream> {
	const api = getElectronAPI();
	if (!api) {
		return captureAppAudioStream(null);
	}
	const resolvedSourceId =
		sourceId && sourceId.startsWith('screen:') ? sourceId : await firstDesktopSourceId('screen');
	if (!resolvedSourceId) {
		throw new Error('出力ループバックの選択対象がありません');
	}
	const armed = await armNativeSystemAudioForNextCapture(
		endpointIds && endpointIds.length > 0 ? {all: false, devices: endpointIds} : {all: true, devices: []},
	);
	return captureWithArmedNativeAudio(resolvedSourceId, armed);
}
