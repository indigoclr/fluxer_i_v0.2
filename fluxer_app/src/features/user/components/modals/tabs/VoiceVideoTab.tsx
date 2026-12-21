// SPDX-License-Identifier: AGPL-3.0-or-later

import {AppErrorBoundary} from '@app/features/app/components/AppErrorBoundary';
import {SettingsSection} from '@app/features/app/components/dialogs/shared/SettingsSection';
import {SettingsTabContainer, SettingsTabContent} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
import {AUDIO_DESCRIPTOR} from '@app/features/i18n/utils/CommonMessageDescriptors';
import MediaPermission from '@app/features/permissions/system/state/MediaPermission';
import {Switch} from '@app/features/ui/components/form/FormSwitch';
import inlineStyles from '@app/features/user/components/modals/tabs/TabInline.module.css';
import {VideoTab} from '@app/features/user/components/modals/tabs/UserVideoTab';
import {VoiceTab} from '@app/features/user/components/modals/tabs/UserVoiceTab';
import {
	IN_CALL_BEHAVIOR_DESCRIPTOR,
	VIDEO_DESCRIPTOR,
} from '@app/features/user/components/settings_utils/section_registry/SharedDescriptors';
import VoicePrompts from '@app/features/voice/state/VoicePrompts';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {DebugLogSection} from '@app/features/voice/studio2/DebugLogSection';
import {StudioPanel} from '@app/features/voice/studio2/StudioPanel';
import MediaEngine, {useMediaEngineVersion} from '@app/features/voice/engine/MediaEngineFacade';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import {MediaDeviceRefreshType, refreshMediaDeviceLists} from '@app/features/voice/utils/MediaDeviceRefresh';
import {startConfiguredDisplayScreenShare, startConfiguredSoundOnlyShare} from '@app/features/voice/utils/ScreenShareStartFlow';
import {
	VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTION_DESCRIPTOR,
	VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useEffect, useState} from 'react';

// Single settings entry per area (spec: オーディオ/ビデオ/Discordへ集約・
// 単一化). There is no voice_video tab and no in-tab pill switcher: the
// three registered tabs audio_settings / video_settings /
// discord_settings are the only entries. Legacy voice_video deep links
// resolve to the audio panel below as an alias, never a second entry.
// Rendered section ids must match the section registry ids for each tab.
// The debug log has exactly one entry: the オーディオ設定 panel below.

const AudioSettingsPanel = observer(() => {
	const {i18n} = useLingui();
	const voiceSettings = VoiceSettings;
	const skipP2pJoinConfirm = VoicePrompts.skipP2pJoinConfirm;
	return (
		<>
			<SettingsSection
				id="studio-mixer"
				tabType="audio_settings"
				title="オーディオ設定（ミキサー）"
				data-flx="user.voice-video-tab.studio-mixer"
			>
				<StudioPanel data-flx="user.voice-video-tab.studio-panel" />
			</SettingsSection>
			<SettingsSection id="audio" title={i18n._(AUDIO_DESCRIPTOR)} data-flx="user.voice-video-tab.audio">
				<VoiceTab voiceSettings={voiceSettings} data-flx="user.voice-video-tab.voice-tab" />
			</SettingsSection>
			<SettingsSection
				id="in-call-behavior"
				title={i18n._(IN_CALL_BEHAVIOR_DESCRIPTOR)}
				data-flx="user.voice-video-tab.in-call-behavior"
			>
				<Switch
					label={i18n._(VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTOR)}
					description={i18n._(VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTION_DESCRIPTOR)}
					value={skipP2pJoinConfirm}
					onChange={(value) => VoicePrompts.setSkipP2pJoinConfirm(value)}
					data-flx="user.voice-video-tab.in-call-behavior.switch.skip-p2p-join-confirm"
				/>
			</SettingsSection>
			<SettingsSection
				id="debug-log"
				tabType="audio_settings"
				title="開発用デバッグログ"
				data-flx="user.voice-video-tab.debug-log"
			>
				<DebugLogSection data-flx="user.voice-video-tab.debug-log-section" />
			</SettingsSection>
		</>
	);
});

const ShareControls: React.FC = observer(() => {
	useMediaEngineVersion();
	const [audioSource, setAudioSource] = useState<'input' | 'output' | 'app'>('app');
	// 共有デバイス粒度: 入力/出力はデバイス単位で選び、deviceIdを
	// startConfiguredSoundOnlyShareへ伝達する（未選択=既定デバイス）。
	const [shareDevices, setShareDevices] = useState<Array<MediaDeviceInfo>>([]);
	const [shareInputDeviceId, setShareInputDeviceId] = useState('');
	const [shareOutputDeviceId, setShareOutputDeviceId] = useState('');
	useEffect(() => {
		let cancelled = false;
		const load = () => {
			navigator.mediaDevices
				?.enumerateDevices()
				.then((devices) => {
					if (!cancelled) setShareDevices(devices);
				})
				.catch(() => {});
		};
		load();
		navigator.mediaDevices?.addEventListener?.('devicechange', load);
		return () => {
			cancelled = true;
			navigator.mediaDevices?.removeEventListener?.('devicechange', load);
		};
	}, []);
	const shareDeviceOptions = shareDevices.filter(
		(d) => d.kind === (audioSource === 'input' ? 'audioinput' : 'audiooutput'),
	);
	const [lastAction, setStatus] = useState('');
	// Live publish state is the confirmation source of truth: a local
	// useState reset on remount and disagreed with shares started or
	// stopped from the call screen (real-device NG: 共有を確認できない).
	const localParticipantSnapshot = Object.values(MediaEngine.participants).find((participant) => participant?.isLocal);
	const isSharing = Boolean(
		MediaEngine.connected && (localParticipantSnapshot?.isScreenShareEnabled || LocalVoiceState.getSelfStream()),
	);
	const status = isSharing
		? '● 画面・音声共有中（通話へpublish済み。プレビューは通話画面で確認できます）'
		: MediaEngine.connected
			? '未共有（通話中。開始すると相手へ届きます）'
			: '未共有（通話に参加してから開始できます）';
	const startScreen = async () => {
		try {
			const didStart = await startConfiguredDisplayScreenShare(null);
			setStatus(didStart ? '画面共有中（通話へpublish済み）' : '画面共有を開始できませんでした（通話中か、選択がキャンセルされました）');
		} catch (e) { setStatus(`画面共有失敗: ${e instanceof Error ? e.message : String(e)}`); }
	};
	const startAudio = async () => {
		try {
			const didStart = await startConfiguredSoundOnlyShare({
				sourceKind: audioSource,
				audioDeviceId: audioSource === 'input' && shareInputDeviceId ? shareInputDeviceId : undefined,
				outputDeviceId: audioSource === 'output' && shareOutputDeviceId ? shareOutputDeviceId : undefined,
			});
			setStatus(didStart ? '音声共有中（相手側は黒画面にSound Only表示）' : '音声共有を開始できませんでした（通話中か、選択がキャンセルされました）');
		} catch (e) { setStatus(`音声共有失敗: ${e instanceof Error ? e.message : String(e)}`); }
	};
	const stopShare = async () => {
		await MediaEngine.setScreenShareEnabled(false).catch(() => {});
		setStatus('未共有');
	};
	const row: React.CSSProperties = {display: 'flex', gap: 8, alignItems: 'center', minHeight: 44, flexWrap: 'wrap'};
	const selectStyle: React.CSSProperties = {minHeight: 44, padding: '10px 16px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 14};
	const buttonStyle: React.CSSProperties = {minHeight: 44, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'};
	return (
		<div data-flx="user.voice-video-tab.share-controls">
			<div style={row}>
				<strong style={{width: 110}}>画面共有</strong>
				<button type="button" style={buttonStyle} onClick={() => void startScreen()}>画面共有を開始（ソース選択）</button>
				<button type="button" style={buttonStyle} disabled={!isSharing} onClick={() => void stopShare()}>停止</button>
			</div>
			<div style={row}>
				<strong style={{width: 110}}>音声共有</strong>
				<select style={selectStyle} value={audioSource} onChange={(e) => setAudioSource(e.target.value as 'input' | 'output' | 'app')} aria-label="音声共有ソース">
					<option value="app">アプリ音声</option>
					<option value="input">共有入力</option>
					<option value="output">共有出力</option>
				</select>
				{audioSource !== 'app' && (
					<select
						style={selectStyle}
						value={audioSource === 'input' ? shareInputDeviceId : shareOutputDeviceId}
						onChange={(e) =>
							audioSource === 'input' ? setShareInputDeviceId(e.target.value) : setShareOutputDeviceId(e.target.value)
						}
						aria-label="共有デバイス"
					>
						<option value="">既定デバイス</option>
						{shareDeviceOptions.map((d) => (
							<option key={d.deviceId} value={d.deviceId}>
								{d.label || d.deviceId}
							</option>
						))}
					</select>
				)}
				<button type="button" style={buttonStyle} onClick={() => void startAudio()}>
					音声共有を開始（別枠）
				</button>
			</div>
			<div style={{minHeight: 24, color: 'var(--text-secondary)', fontSize: 14}} data-flx="user.voice-video-tab.share-status">
				状態: {status}{lastAction ? ` / ${lastAction}` : ''} / 音声共有は別枠で共有入力・共有出力・アプリ音声を選べ、相手側は黒画面にSound Onlyと表示されます。範囲共有は未実装です（リージョンキャプチャは今後の実装対象）。通話中の画面共有ピッカー「音声共有」タブでも選択できます。
			</div>
		</div>
	);
});

const VideoSettingsPanel = observer(() => {
	const {i18n} = useLingui();
	const voiceSettings = VoiceSettings;
	return (
		<>
			<SettingsSection
				id="studio-video"
				tabType="video_settings"
				title="画面共有・音声共有"
				data-flx="user.voice-video-tab.share"
			>
				<ShareControls data-flx="user.voice-video-tab.share-controls-section" />
			</SettingsSection>
			<SettingsSection
				id="studio-camera"
				tabType="video_settings"
				title={i18n._(VIDEO_DESCRIPTOR)}
				data-flx="user.voice-video-tab.video"
			>
				{/* Fault isolation: camera/device enumeration must not take the
				    whole video tab (or the share controls above) down with it. */}
				<AppErrorBoundary
					fallback={() => (
						<div data-flx="user.voice-video-tab.video-error">
							ビデオ設定を開けませんでした。カメラデバイスの読み込みに失敗しています。画面共有・音声共有は上の欄から使えます。
						</div>
					)}
					data-flx="user.voice-video-tab.video-error-boundary"
				>
					<VideoTab voiceSettings={voiceSettings} data-flx="user.voice-video-tab.video-tab" />
				</AppErrorBoundary>
			</SettingsSection>
		</>
	);
});

const VoiceVideoTab: React.FC = observer(() => {
	return (
		<SettingsTabContainer data-flx="user.voice-video-tab.settings-tab-container">
			<SettingsTabContent data-flx="user.voice-video-tab.settings-tab-content">
				<AudioSettingsPanel data-flx="user.voice-video-tab.audio-panel" />
			</SettingsTabContent>
		</SettingsTabContainer>
	);
});

export default VoiceVideoTab;

export const VoiceVideoInlineContent = observer(() => {
	useEffect(() => {
		if (MediaPermission.microphoneExplicitlyDenied && MediaPermission.cameraExplicitlyDenied) {
			return;
		}
		void refreshMediaDeviceLists({type: MediaDeviceRefreshType.audio});
	}, []);
	return (
		<div className={inlineStyles.container} data-flx="user.voice-video-tab.voice-video-inline-content.div">
			<AudioSettingsPanel data-flx="user.voice-video-tab.voice-video-inline-content.audio-panel" />
		</div>
	);
});

export const AudioSettingsInlineContent: React.FC = () => (
	<div className={inlineStyles.container} data-flx="user.voice-video-tab.audio-settings-inline.div">
		<AudioSettingsPanel data-flx="user.voice-video-tab.audio-settings-inline.panel" />
	</div>
);

export const VideoSettingsInlineContent: React.FC = () => (
	<div className={inlineStyles.container} data-flx="user.voice-video-tab.video-settings-inline.div">
		<VideoSettingsPanel data-flx="user.voice-video-tab.video-settings-inline.panel" />
	</div>
);
