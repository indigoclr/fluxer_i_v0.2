// SPDX-License-Identifier: AGPL-3.0-or-later

import VoiceDevicePermissionState from '@app/features/voice/engine/VoiceDevicePermissionState';
import type VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {resolveEffectiveDeviceId} from '@app/features/voice/utils/VoiceDeviceManager';

// 音声選択はカスタム音声のみ。ノイズ抑制・エコーキャンセレーション・
// 自動音量調整は本体ごと除去済みで、捕捉制約でも常時 false を明示し
// ブラウザ側の処理も信号経路へ入れない。画面チェーンがそのまま信号の流れになる。
export interface ResolvedVoiceProcessing {
	stereoCapture: boolean;
}

export function resolveVoiceProcessingFromState(store: typeof VoiceSettings): ResolvedVoiceProcessing {
	return {stereoCapture: store.getStereoMicrophone() === true};
}

export function getActiveInputDeviceLabel(store: typeof VoiceSettings): string | null {
	const {inputDevices} = VoiceDevicePermissionState.getState();
	const effectiveId = resolveEffectiveDeviceId(store.inputDeviceId, inputDevices);
	if (!effectiveId) return null;
	const device = inputDevices.find((d) => d.deviceId === effectiveId);
	return device?.label || null;
}

export function buildRecordingAudioConstraints(store: typeof VoiceSettings): MediaTrackConstraints {
	return {
		echoCancellation: false,
		noiseSuppression: false,
		autoGainControl: false,
		...(store.inputDeviceId === 'default' ? {} : {deviceId: {ideal: store.inputDeviceId}}),
	};
}
