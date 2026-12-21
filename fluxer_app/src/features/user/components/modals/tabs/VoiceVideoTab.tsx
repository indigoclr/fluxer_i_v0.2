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
import {DiscordSettingsTab} from '@app/features/voice/studio2/DiscordSettingsTab';
import {StudioPanel} from '@app/features/voice/studio2/StudioPanel';
import {MediaDeviceRefreshType, refreshMediaDeviceLists} from '@app/features/voice/utils/MediaDeviceRefresh';
import {
	VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTION_DESCRIPTOR,
	VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useEffect, useRef, useState} from 'react';

// Entry wiring: the existing voice_video tab stays reachable from normal
// startup (設定 > Voice & video) and now hosts the studio panels behind a
// fixed-height オーディオ設定 / ビデオ設定 / Discord設定 switcher, so every
// panel is discoverable today. The same components are registered as the
// audio_settings / video_settings / discord_settings tabs (type, tab list,
// AllSettingsRenderer, section registry, search index) and resolve in the
// normal desktop/mobile settings view through DesktopSettingsTabs. Rendered
// section ids must match the section registry ids for each tab.
// The debug log has exactly one entry: the オーディオ設定 panel below.

type StudioSettingsPanel = 'audio' | 'video' | 'discord';

const PANEL_TABS: Array<{id: StudioSettingsPanel; label: string}> = [
	{id: 'audio', label: 'オーディオ設定'},
	{id: 'video', label: 'ビデオ設定'},
	{id: 'discord', label: 'Discord設定'},
];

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

const ShareControls: React.FC = () => {
	const [source, setSource] = useState('画面全体');
	const [audioSource, setAudioSource] = useState('アプリ音声');
	const [status, setStatus] = useState('未共有');
	const streamRef = useRef<MediaStream | null>(null);
	const stopShare = () => { streamRef.current?.getTracks().forEach((t) => t.stop()); streamRef.current = null; setStatus('未共有'); };
	const startScreen = async () => {
		try {
			const stream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: true});
			streamRef.current = stream;
			setStatus(`画面共有中: ${source}（映像${stream.getVideoTracks().length}・音声${stream.getAudioTracks().length}トラック実捕捉）`);
		} catch (e) { setStatus(`画面共有失敗: ${e instanceof Error ? e.message : String(e)}`); }
	};
	const startAudio = async () => {
		try {
			const stream = audioSource === '入力デバイス'
				? await navigator.mediaDevices.getUserMedia({audio: true})
				: await navigator.mediaDevices.getDisplayMedia({video: true, audio: true});
			streamRef.current = stream;
			setStatus(`音声共有中（画面なし画面共有）: ${audioSource}（音声${stream.getAudioTracks().length}トラック実捕捉）`);
		} catch (e) { setStatus(`音声共有失敗: ${e instanceof Error ? e.message : String(e)}`); }
	};
	const row: React.CSSProperties = {display: 'flex', gap: 8, alignItems: 'center', height: 36, minHeight: 36};
	return (
		<div data-flx="user.voice-video-tab.share-controls">
			<div style={row}>
				<strong style={{width: 110}}>画面共有</strong>
				<select style={{minHeight: 44, padding: '10px 16px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 14}} value={source} onChange={(e) => setSource(e.target.value)} aria-label="画面共有ソース">
					<option>画面全体</option>
					<option>ウィンドウ</option>
					<option>範囲共有（リージョン）</option>
				</select>
				<button type="button" style={{minHeight: 36, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'}} onClick={() => void startScreen()}>画面共有を開始</button>
				<button type="button" style={{minHeight: 36, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'}} onClick={stopShare}>停止</button>
			</div>
			<div style={row}>
				<strong style={{width: 110}}>音声共有</strong>
				<select style={{minHeight: 44, padding: '10px 16px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 14}} value={audioSource} onChange={(e) => setAudioSource(e.target.value)} aria-label="音声共有ソース">
					<option>アプリ音声</option>
					<option>入力デバイス</option>
					<option>出力デバイス</option>
				</select>
				<button type="button" style={{minHeight: 36, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'}} onClick={() => void startAudio()}>
					音声共有を開始
				</button>
			</div>
			<div style={{height: 24, minHeight: 24, color: 'var(--text-secondary)', fontSize: 14}} data-flx="user.voice-video-tab.share-status">
				状態: {status} / 範囲共有はリージョンキャプチャ方式 / アプリ音声も選択できます
			</div>
		</div>
	);
};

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

const DiscordSettingsPanel: React.FC = () => (
	<SettingsSection
		id="discord-mode"
		tabType="discord_settings"
		title="Discord設定"
		data-flx="user.voice-video-tab.discord-settings"
	>
		<DiscordSettingsTab data-flx="user.voice-video-tab.discord-settings-tab" />
	</SettingsSection>
);

const VoiceVideoSections: React.FC = () => {
	const [panel, setPanel] = useState<StudioSettingsPanel>('audio');
	return (
		<>
			<div
				role="tablist"
				aria-label="オーディオ・ビデオ・Discord設定"
				style={{
					height: 40,
					minHeight: 40,
					display: 'flex',
					gap: 8,
					alignItems: 'center',
					overflow: 'hidden',
				}}
				data-flx="user.voice-video-tab.panel-tabs"
			>
				{PANEL_TABS.map((tab) => (
					<button
						key={tab.id}
						type="button"
						role="tab"
						aria-selected={panel === tab.id}
						onClick={() => setPanel(tab.id)}
						style={{
							height: 32,
							padding: '0 14px',
							borderRadius: 8,
							border: '1px solid var(--background-modifier-accent)',
							background: panel === tab.id ? 'var(--background-secondary)' : 'transparent',
							color: 'var(--text-primary)',
							fontSize: 13,
							fontWeight: panel === tab.id ? 700 : 400,
							cursor: 'pointer',
						}}
						data-flx={`user.voice-video-tab.panel-tab.${tab.id}`}
					>
						{tab.label}
					</button>
				))}
			</div>
			<div style={{minHeight: 320}} data-flx="user.voice-video-tab.panel-body">
				{panel === 'audio' && <AudioSettingsPanel data-flx="user.voice-video-tab.audio-panel" />}
				{panel === 'video' && <VideoSettingsPanel data-flx="user.voice-video-tab.video-panel" />}
				{panel === 'discord' && <DiscordSettingsPanel data-flx="user.voice-video-tab.discord-panel" />}
			</div>
		</>
	);
};

const VoiceVideoTab: React.FC = observer(() => {
	return (
		<SettingsTabContainer data-flx="user.voice-video-tab.settings-tab-container">
			<SettingsTabContent data-flx="user.voice-video-tab.settings-tab-content">
				<VoiceVideoSections data-flx="user.voice-video-tab.voice-video-sections" />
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
			<VoiceVideoSections data-flx="user.voice-video-tab.voice-video-inline-content.voice-video-sections" />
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
