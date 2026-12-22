// SPDX-License-Identifier: AGPL-3.0-or-later

import styles from '@app/features/app/components/layout/UserArea.module.css';
import type {UserAreaMuteReason} from '@app/features/app/components/layout/UserAreaState';
import {CustomStatusDisplay} from '@app/features/app/components/shared/custom_status_display/CustomStatusDisplay';
import {reportSkeletonVoicePresence} from '@app/features/app/components/skeleton/SkeletonLayoutMemory';
import {getStatusTypeLabel} from '@app/features/app/constants/AppConstants';
import {useContextMenuHoverState} from '@app/features/app/hooks/useContextMenuHoverState';
import * as VoiceStateCommands from '@app/features/devtools/commands/VoiceStateCommands';
import Keybind from '@app/features/input/state/InputKeybind';
import {createNamedLoadableComponent} from '@app/features/platform/components/loadable/LoadableComponent';
import NetworkReachability from '@app/features/platform/state/NetworkReachability';
import Presence from '@app/features/presence/state/Presence';
import {SettingsContextMenu} from '@app/features/ui/action_menu/SettingsContextMenu';
import * as ContextMenuCommands from '@app/features/ui/commands/ContextMenuCommands';
import {FocusRingWrapper} from '@app/features/ui/components/FocusRingWrapper';
import {NotificationDot} from '@app/features/ui/components/NotificationDot';
import {StatusAwareAvatar} from '@app/features/ui/components/StatusAwareAvatar';
import FocusRing from '@app/features/ui/focus_ring/FocusRing';
import {useClearedOnInput} from '@app/features/ui/hooks/useLayoutHeldUntilInput';
import {usePopout} from '@app/features/ui/hooks/usePopout';
import {TooltipWithKeybind} from '@app/features/ui/keybind_hint/KeybindHint';
import {Popout} from '@app/features/ui/popover/PopoverPopout';
import MobileLayout from '@app/features/ui/state/MobileLayout';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import {openStudioSettingsModal, openUserSettingsModal} from '@app/features/user/commands/UserSettingsModalCommands';
import {
	USER_SETTINGS_LABEL_DESCRIPTOR,
	USER_SETTINGS_PRIVACY_REVIEW_NEEDED_DESCRIPTOR,
} from '@app/features/user/components/settings_utils/SettingsConstants';
import type {User} from '@app/features/user/models/User';
import UserSettings from '@app/features/user/state/UserSettings';
import * as NicknameUtils from '@app/features/user/utils/NicknameUtils';
import {LazyVoiceAudioSettingsMenu} from '@app/features/voice/components/LazyVoiceComponents';
import {VoiceConnectionStatus} from '@app/features/voice/components/VoiceConnectionStatus';
import {getEffectiveAudioState} from '@app/features/voice/engine/VoiceEffectiveAudioState';
import VoiceRuntime from '@app/features/voice/engine/VoiceRuntime';
import {useMediaDevices} from '@app/features/voice/hooks/useMediaDevices';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import StageChannels from '@app/features/voice/state/StageChannels';
import StageStartDraft from '@app/features/voice/state/StageStartDraft';
import {STAGE_ENDED_DESCRIPTOR} from '@app/features/voice/utils/StageMessageDescriptors';
import {installDebugActionRecorder, recordDebugAction} from '@app/features/voice/studio2/debugLogger';
import {DiscordMode} from '@app/features/voice/studio2/DiscordMode';
import {StudioMixerOverlay} from '@app/features/voice/studio2/StudioPanel';
import {isStageChannelId} from '@app/features/voice/utils/StageUtils';
import {
	getVoiceDeafenedByModeratorsStatusLabel,
	VOICE_DEAFEN_SELF_DESCRIPTOR,
	VOICE_MUTED_BY_MODERATORS_DESCRIPTOR,
	VOICE_NO_SPEAK_PERMISSION_DESCRIPTOR,
	VOICE_UNDEAFEN_SELF_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {StatusTypes} from '@fluxer/constants/src/StatusConstants';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {GearIcon, SpeakerHighIcon, SpeakerSlashIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useEffect, useRef, useState} from 'react';

const UserAreaPopout = createNamedLoadableComponent<Record<string, never>>({
	displayName: 'UserAreaPopout',
	load: async () => (await import('@app/features/app/components/floating/UserAreaPopout')).UserAreaPopout,
});

// PTT index-finger icon (io build32: マイク形でなく人差し指). Hand-drawn:
// index finger extended upward (pressing), middle/ring/pinky curled,
// thumb across the palm. Not a microphone silhouette.
const PttFingerIcon: React.FC<{className?: string; 'data-flx'?: string}> = ({className, 'data-flx': dataFlx}) => (
	<svg
		viewBox="0 0 24 24"
		width="1em"
		height="1em"
		fill="currentColor"
		aria-hidden="true"
		focusable="false"
		className={className}
		style={{verticalAlign: '-0.12em', flex: 'none'}}
		data-flx={dataFlx}
	>
		<path d="M9.2 21.6v-7.1c0-.7-.2-1.3-.7-1.9L6.2 9.4c-.5-.7-.4-1.6.3-2.1.6-.5 1.5-.4 2 .2l1.7 1.9V4.1c0-1.1.9-2 2-2s2 .9 2 2v5.4c.5-.6 1.3-.9 2-.6.8.3 1.2 1.1 1.1 1.9.6-.3 1.4-.2 1.9.3.5.6.7 1.4.4 2.1l-1 3.4c-.7 2.7-3.1 4.6-5.9 4.6H9.2Z" />
		<path
			d="M14.2 11.4v2.1M17.3 11.7v2"
			fill="none"
			stroke="var(--background-secondary, #2b2d31)"
			strokeWidth="1.1"
			strokeLinecap="round"
		/>
	</svg>
);

const USER_CONTROLS_DESCRIPTOR = msg({
	message: 'User controls',
	comment: 'Short label in the app layout user area.',
});
const OPEN_USER_MENU_FOR_DESCRIPTOR = msg({
	message: 'Open user menu for {displayName}',
	comment: 'Short label in the app layout user area. Preserve {displayName}; it is inserted by code.',
});
const VOICE_CONNECTION_HEIGHT_VARIABLE = '--layout-voice-connection-height';

export function getResizeObserverEntryBlockSize(entry: ResizeObserverEntry): number {
	const borderBoxSize = entry.borderBoxSize;
	const firstBorderBoxSize = Array.isArray(borderBoxSize) ? borderBoxSize[0] : borderBoxSize;
	return firstBorderBoxSize?.blockSize ?? entry.contentRect.height;
}

interface UserAreaInnerProps {
	user: User;
	isMuted: boolean;
	isDeafened: boolean;
	isGuildMuted?: boolean;
	isGuildDeafened?: boolean;
	isPermissionMuted?: boolean;
	muteReason?: UserAreaMuteReason;
}

const UserAreaInner = observer(
	({
		user,
		isMuted,
		isDeafened,
		isGuildMuted = false,
		isGuildDeafened = false,
		isPermissionMuted = false,
		muteReason = null,
	}: UserAreaInnerProps) => {
		const {i18n} = useLingui();
		const {isOpen, openProps} = usePopout('user-area');
		const status = NetworkReachability.online ? Presence.getStatus(user.id) : StatusTypes.OFFLINE;
		const customStatus = Presence.getCustomStatus(user.id);
		const {inputDevices, outputDevices} = useMediaDevices();
		const voiceConnectionRef = useRef<HTMLDivElement | null>(null);
		const voiceConnectionHeightFrameRef = useRef<number | null>(null);
		const voiceConnectionHeightRef = useRef<number | null>(null);
		const lastStageRef = useRef<string | null>(null);
		const micButtonRef = useRef<HTMLButtonElement | null>(null);
		const micRingRef = useRef<HTMLDivElement | null>(null);
		const speakerButtonRef = useRef<HTMLButtonElement | null>(null);
		const speakerRingRef = useRef<HTMLDivElement | null>(null);
		const settingsButtonRef = useRef<HTMLButtonElement | null>(null);
		const micContextMenuOpen = useContextMenuHoverState(micButtonRef);
		const speakerContextMenuOpen = useContextMenuHoverState(speakerButtonRef);
		const settingsContextMenuOpen = useContextMenuHoverState(settingsButtonRef);
		const handleMicContextMenu = (event: React.MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();
			ContextMenuCommands.openFromEvent(event, (props) => (
				<LazyVoiceAudioSettingsMenu
					inputDevices={inputDevices}
					outputDevices={outputDevices}
					onClose={props.onClose}
					data-flx="app.user-area.handle-mic-context-menu.voice-audio-settings-menu"
				/>
			));
		};
		const handleSpeakerContextMenu = (event: React.MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();
			ContextMenuCommands.openFromEvent(event, (props) => (
				<LazyVoiceAudioSettingsMenu
					inputDevices={inputDevices}
					outputDevices={outputDevices}
					onClose={props.onClose}
					data-flx="app.user-area.handle-speaker-context-menu.voice-audio-settings-menu"
				/>
			));
		};
		const privacySetupPending = UserSettings.isPrivacySetupPending();
		const settingsLabel = privacySetupPending
			? i18n._(USER_SETTINGS_PRIVACY_REVIEW_NEEDED_DESCRIPTOR)
			: i18n._(USER_SETTINGS_LABEL_DESCRIPTOR);
		const storeConnectedChannelId = VoiceRuntime.channelId;
		const hasVoiceConnection =
			!MobileLayout.enabled && !!storeConnectedChannelId && !StageStartDraft.hidesConnection(storeConnectedChannelId);
		const [endedStageSlot, setEndedStageSlot] = useState(false);
		const [mixerOpen, setMixerOpen] = useState(false);
		const [discordModeOpen, setDiscordModeOpen] = useState(false);
		// Profile mic button toggles PTT enable/disable (io 2026-12-21).
		// PTT basic setting is off; right Ctrl remains the default key and
		// the on/off tone sounds only while PTT is effective (keybind path).
		const pttEnabled = Keybind.isPushToTalkEnabled();
		const handlePttToggle = () => {
			Keybind.toggleTransmitMode();
			recordDebugAction('PTT有効/無効切替');
		};
		useEffect(() => {
			installDebugActionRecorder();
		}, []);
		if (hasVoiceConnection) {
			lastStageRef.current =
				storeConnectedChannelId && isStageChannelId(storeConnectedChannelId) ? storeConnectedChannelId : null;
			if (endedStageSlot) setEndedStageSlot(false);
		} else if (lastStageRef.current) {
			const endedChannelId = lastStageRef.current;
			lastStageRef.current = null;
			if (StageChannels.hasEnded(endedChannelId) && voiceConnectionHeightRef.current) setEndedStageSlot(true);
		}
		useClearedOnInput(endedStageSlot, () => setEndedStageSlot(false));
		const panelShown = hasVoiceConnection || endedStageSlot;
		useEffect(() => {
			const root = document.documentElement;
			const clearHeight = () => {
				voiceConnectionHeightRef.current = null;
				root.style.removeProperty(VOICE_CONNECTION_HEIGHT_VARIABLE);
			};
			if (!panelShown) {
				clearHeight();
				reportSkeletonVoicePresence(false, 0);
				return;
			}
			const element = voiceConnectionRef.current;
			if (!element || typeof ResizeObserver === 'undefined') {
				clearHeight();
				reportSkeletonVoicePresence(false, 0);
				return;
			}
			let pendingHeight: number | null = null;
			const applyHeight = (height: number) => {
				const roundedHeight = Math.round(height);
				if (roundedHeight > 0) {
					if (voiceConnectionHeightRef.current !== roundedHeight) {
						voiceConnectionHeightRef.current = roundedHeight;
						root.style.setProperty(VOICE_CONNECTION_HEIGHT_VARIABLE, `${roundedHeight}px`);
						reportSkeletonVoicePresence(true, roundedHeight);
					}
				} else {
					clearHeight();
				}
			};
			const flushHeight = () => {
				voiceConnectionHeightFrameRef.current = null;
				if (pendingHeight === null) return;
				applyHeight(pendingHeight);
				pendingHeight = null;
			};
			const scheduleHeight = (height: number) => {
				pendingHeight = height;
				if (voiceConnectionHeightFrameRef.current !== null) return;
				voiceConnectionHeightFrameRef.current = window.requestAnimationFrame(flushHeight);
			};
			const observer = new ResizeObserver((entries) => {
				const entry = entries[0];
				if (!entry) return;
				scheduleHeight(getResizeObserverEntryBlockSize(entry));
			});
			observer.observe(element);
			return () => {
				observer.disconnect();
				if (voiceConnectionHeightFrameRef.current !== null) {
					window.cancelAnimationFrame(voiceConnectionHeightFrameRef.current);
					voiceConnectionHeightFrameRef.current = null;
				}
				clearHeight();
			};
		}, [panelShown]);
		const wrapperClassName = styles.userAreaInnerWrapper;
		const speakerLabel = (() => {
			if (isGuildDeafened) return getVoiceDeafenedByModeratorsStatusLabel(i18n, true);
			if (isDeafened) return i18n._(VOICE_UNDEAFEN_SELF_DESCRIPTOR);
			return i18n._(VOICE_DEAFEN_SELF_DESCRIPTOR);
		})();
		const displayName = NicknameUtils.getNickname(user, null);
		return (
			<section
				className={wrapperClassName}
				aria-label={i18n._(USER_CONTROLS_DESCRIPTOR)}
				data-jump-section="user-area"
				data-flx="app.user-area.user-area-inner.section"
			>
				{panelShown && (
					<div ref={voiceConnectionRef} data-flx="app.user-area.user-area-inner.div">
						{hasVoiceConnection ? (
							<div
								className={styles.voiceConnectionWrapper}
								data-flx="app.user-area.user-area-inner.voice-connection-wrapper"
							>
								<VoiceConnectionStatus data-flx="app.user-area.user-area-inner.voice-connection-status" />
							</div>
						) : (
							<div
								className={clsx(styles.voiceConnectionWrapper, styles.stageEndedSlot)}
								style={{height: `${voiceConnectionHeightRef.current ?? 0}px`}}
								data-flx="app.user-area.user-area-inner.stage-ended-slot"
							>
								<p className={styles.stageEndedText} data-flx="app.user-area.user-area-inner.stage-ended-text">
									{i18n._(STAGE_ENDED_DESCRIPTOR)}
								</p>
							</div>
						)}
					</div>
				)}
				<div
					style={{display: 'flex', gap: 4, height: 36, minHeight: 36, alignItems: 'center', padding: '0 8px', overflow: 'hidden'}}
					data-flx="app.user-area.discord-mode-row"
				>
					<button
						type="button"
						aria-label="Discordモード"
						aria-pressed={discordModeOpen}
						title="Discordモード"
						onClick={() => { setDiscordModeOpen((open) => !open); recordDebugAction('Discordモードボタン（トグル）'); }}
						style={{height: 30, flex: 1, minWidth: 0, padding: '0 8px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'}}
						data-flx="discord.mode-button"
					>
						Discordモード
					</button>
				</div>
				<div className={styles.userAreaContainer} data-flx="app.user-area.user-area-inner.user-area-container">
					<Popout
						data-flx="app.user-area.user-area-inner.popout"
						{...openProps}
						render={() => <UserAreaPopout data-flx="app.user-area.user-area-inner.user-area-popout" />}
						containerClass={styles.popoutContainer}
						position="top"
						offsetMainAxis={12}
					>
						<FocusRingWrapper focusRingOffset={-2} data-flx="app.user-area.user-area-inner.focus-ring-wrapper">
							<div
								className={clsx(styles.userInfo, isOpen && styles.active)}
								role="button"
								aria-label={i18n._(OPEN_USER_MENU_FOR_DESCRIPTOR, {displayName})}
								aria-haspopup="dialog"
								aria-expanded={isOpen}
								tabIndex={0}
								data-jump-section-entry="true"
								data-flx="app.user-area.user-area-inner.user-info"
							>
								<StatusAwareAvatar
									user={user}
									size={32}
									status={NetworkReachability.online ? undefined : StatusTypes.OFFLINE}
									data-flx="app.user-area.user-area-inner.status-aware-avatar"
								/>
								<div className={styles.userInfoText} data-flx="app.user-area.user-area-inner.user-info-text">
									<div className={styles.userName} data-flx="app.user-area.user-area-inner.user-name">
										{displayName}
									</div>
									<div className={styles.userStatus} data-flx="app.user-area.user-area-inner.user-status">
										<div
											className={clsx(styles.hoverRoll, isOpen && styles.forceHover)}
											data-flx="app.user-area.user-area-inner.hover-roll"
										>
											<div className={styles.hovered} data-flx="app.user-area.user-area-inner.hovered">
												{NicknameUtils.formatTagForStreamerMode(user.tag)}
											</div>
											<div className={styles.defaultState} data-flx="app.user-area.user-area-inner.default-state">
												{customStatus ? (
													<CustomStatusDisplay
														customStatus={customStatus}
														className={styles.userCustomStatus}
														showTooltip
														constrained
														animateOnParentHover
														data-flx="app.user-area.user-area-inner.user-custom-status"
													/>
												) : (
													<span
														className={styles.userStatusLabel}
														data-flx="app.user-area.user-area-inner.user-status-label"
													>
														{getStatusTypeLabel(i18n, status)}
													</span>
												)}
											</div>
										</div>
									</div>
								</div>
							</div>
						</FocusRingWrapper>
					</Popout>
					<div className={styles.controlsContainer} data-flx="app.user-area.user-area-inner.controls-container">
						<Tooltip text={() => `PTT有効/無効切替（現在${pttEnabled ? '有効・右Ctrlで送信' : '無効'}）`} data-flx="app.user-area.user-area-inner.tooltip.ptt">
							<FocusRing offset={-2} focusTarget={micButtonRef} ringTarget={micRingRef} data-flx="app.user-area.user-area-inner.focus-ring.ptt">
								<div ref={micRingRef} data-flx="app.user-area.user-area-inner.div.ptt">
									<button
										ref={micButtonRef}
										type="button"
										aria-label="PTT有効/無効切替"
										aria-pressed={pttEnabled}
										title="PTT有効/無効切替"
										className={clsx(styles.controlButton, micContextMenuOpen && styles.contextMenuHover)}
										data-ptt-enabled={pttEnabled}
										style={{width: 'auto', padding: '0 6px', gap: 2, fontSize: 11, fontWeight: 700, background: pttEnabled ? 'rgba(35,165,90,0.25)' : undefined, color: pttEnabled ? '#3ba55d' : undefined}}
										onClick={handlePttToggle}
										onContextMenu={handleMicContextMenu}
										data-flx="app.user-area.ptt-button"
									>
										<PttFingerIcon className={styles.controlIcon} data-flx="app.user-area.user-area-inner.control-icon.ptt" />
									</button>
								</div>
							</FocusRing>
						</Tooltip>
						<Tooltip text={() => 'ミキサー'} data-flx="app.user-area.user-area-inner.tooltip.mixer">
							<button
								type="button"
								aria-label="ミキサー"
								aria-pressed={mixerOpen}
								title="ミキサー"
								className={clsx(styles.controlButton, mixerOpen && styles.contextMenuHover)}
								onClick={() => { setMixerOpen((open) => !open); recordDebugAction('ミキサーボタン（プロフィール横・トグル）'); }}
								data-flx="app.user-area.user-area-inner.studio-mixer-button"
							>
								<svg className={styles.controlIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><line x1="6" y1="3" x2="6" y2="21"/><line x1="12" y1="3" x2="12" y2="21"/><line x1="18" y1="3" x2="18" y2="21"/><rect x="3.5" y="7" width="5" height="3" rx="1" fill="currentColor" stroke="none"/><rect x="9.5" y="13" width="5" height="3" rx="1" fill="currentColor" stroke="none"/><rect x="15.5" y="5" width="5" height="3" rx="1" fill="currentColor" stroke="none"/></svg>
							</button>
						</Tooltip>
						<Tooltip
							text={() => (
								<TooltipWithKeybind
									label={speakerLabel}
									action={isGuildDeafened ? undefined : 'voice_toggle_deafen'}
									data-flx="app.user-area.user-area-inner.tooltip-with-keybind--2"
								/>
							)}
							data-flx="app.user-area.user-area-inner.tooltip--2"
						>
							<FocusRing
								offset={-2}
								enabled={!isGuildDeafened}
								focusTarget={speakerButtonRef}
								ringTarget={speakerRingRef}
								data-flx="app.user-area.user-area-inner.focus-ring--2"
							>
								<div ref={speakerRingRef} data-flx="app.user-area.user-area-inner.div--3">
									<button
										ref={speakerButtonRef}
										type="button"
										aria-label={speakerLabel}
										className={clsx(
											styles.controlButton,
											(isDeafened || isGuildDeafened) && styles.active,
											isGuildDeafened && styles.disabled,
											speakerContextMenuOpen && styles.contextMenuHover,
										)}
										onClick={isGuildDeafened ? undefined : () => VoiceStateCommands.toggleSelfDeaf(null)}
										onContextMenu={handleSpeakerContextMenu}
										disabled={isGuildDeafened}
										data-flx="app.user-area.user-area-inner.control-button.deafen"
									>
										{isDeafened || isGuildDeafened ? (
											<SpeakerSlashIcon
												className={styles.controlIcon}
												data-flx="app.user-area.user-area-inner.control-icon--3"
											/>
										) : (
											<SpeakerHighIcon
												className={styles.controlIcon}
												data-flx="app.user-area.user-area-inner.control-icon--4"
											/>
										)}
									</button>
								</div>
							</FocusRing>
						</Tooltip>
						<Tooltip
							text={() => (
								<TooltipWithKeybind
									label={settingsLabel}
									action="system_toggle_settings"
									data-flx="app.user-area.user-area-inner.tooltip-with-keybind--3"
								/>
							)}
							data-flx="app.user-area.user-area-inner.tooltip--3"
						>
							<FocusRing offset={-2} data-flx="app.user-area.user-area-inner.focus-ring--3">
								<button
									ref={settingsButtonRef}
									type="button"
									aria-label={settingsLabel}
									className={clsx(styles.controlButton, settingsContextMenuOpen && styles.contextMenuHover)}
									onClick={openUserSettingsModal}
									onContextMenu={(event) => {
										event.preventDefault();
										event.stopPropagation();
										ContextMenuCommands.openFromEvent(event, (props) => (
											<SettingsContextMenu
												onClose={props.onClose}
												data-flx="app.user-area.user-area-inner.settings-context-menu"
											/>
										));
									}}
									data-flx="app.user-area.user-area-inner.control-button.settings-click"
								>
									<GearIcon
										className={clsx(styles.controlIcon, privacySetupPending && styles.controlIconWithDot)}
										data-flx="app.user-area.user-area-inner.control-icon--5"
									/>
									{privacySetupPending && (
										<NotificationDot
											className={styles.controlDot}
											data-flx="app.user-area.user-area-inner.privacy-review-dot"
										/>
									)}
								</button>
							</FocusRing>
						</Tooltip>
					</div>
				</div>
				{mixerOpen && <StudioMixerOverlay onClose={() => setMixerOpen(false)} data-flx="app.user-area.mixer-overlay" />}
				{discordModeOpen && (
					<DiscordMode
						onClose={() => setDiscordModeOpen(false)}
						onOpenSettings={() => openStudioSettingsModal('discord_settings')}
						onOpenMixer={() => setMixerOpen((open) => !open)}
						data-flx="app.user-area.discord-mode"
					/>
				)}
			</section>
		);
	},
);

// Mobile layout entry: the desktop user area is hidden on mobile, so
// mixer / Discord / PTT get a fixed bottom bar instead of disappearing.
// Buttons toggle (re-click closes), same as desktop.
const MobileStudioEntries = observer(() => {
	const [mixerOpen, setMixerOpen] = useState(false);
	const [discordModeOpen, setDiscordModeOpen] = useState(false);
	const pttEnabled = Keybind.isPushToTalkEnabled();
	useEffect(() => {
		installDebugActionRecorder();
	}, []);
	const buttonStyle = (active: boolean): React.CSSProperties => ({
		flex: 1,
		minHeight: 48,
		border: 'none',
		background: active ? 'var(--background-modifier-selected, rgba(255,255,255,0.12))' : 'transparent',
		color: 'var(--text-primary)',
		fontSize: 13,
		fontWeight: 700,
		cursor: 'pointer',
	});
	return (
		<>
			<nav
				aria-label="スタジオ"
				style={{
					position: 'fixed',
					left: 0,
					right: 0,
					bottom: 0,
					zIndex: 900,
					display: 'flex',
					background: 'var(--background-secondary, #2b2d31)',
					borderTop: '1px solid var(--background-modifier-accent)',
					paddingBottom: 'env(safe-area-inset-bottom)',
				}}
				data-flx="app.user-area.mobile-studio-entries"
			>
				<button
					type="button"
					aria-label="PTT有効/無効切替"
					aria-pressed={pttEnabled}
					style={buttonStyle(pttEnabled)}
					onClick={() => { Keybind.toggleTransmitMode(); recordDebugAction('モバイル: PTT有効/無効切替'); }}
					data-flx="app.user-area.mobile-studio-entries.ptt"
				>
					<PttFingerIcon data-flx="app.user-area.mobile-studio-entries.ptt-icon" />

				</button>
				<button
					type="button"
					aria-label="Discordモード"
					aria-pressed={discordModeOpen}
					style={buttonStyle(discordModeOpen)}
					onClick={() => { setDiscordModeOpen((open) => !open); recordDebugAction('モバイル: Discordボタン（トグル）'); }}
					data-flx="app.user-area.mobile-studio-entries.discord"
				>
					Discord
				</button>
				<button
					type="button"
					aria-label="ミキサー"
					aria-pressed={mixerOpen}
					style={buttonStyle(mixerOpen)}
					onClick={() => { setMixerOpen((open) => !open); recordDebugAction('モバイル: ミキサーボタン（トグル）'); }}
					data-flx="app.user-area.mobile-studio-entries.mixer"
				>
					<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><line x1="6" y1="3" x2="6" y2="21"/><line x1="12" y1="3" x2="12" y2="21"/><line x1="18" y1="3" x2="18" y2="21"/></svg>
				</button>
			</nav>
			{mixerOpen && <StudioMixerOverlay onClose={() => setMixerOpen(false)} data-flx="app.user-area.mobile-mixer-overlay" />}
			{discordModeOpen && (
				<DiscordMode
					onClose={() => setDiscordModeOpen(false)}
					onOpenSettings={() => openStudioSettingsModal('discord_settings')}
						onOpenMixer={() => setMixerOpen((open) => !open)}
					data-flx="app.user-area.mobile-discord-mode"
				/>
			)}
		</>
	);
});

export const UserArea = observer(function UserArea({user}: {user: User}) {
	const connectedGuildId = VoiceRuntime.guildId;
	const draftHidden = StageStartDraft.hidesConnection(VoiceRuntime.channelId);
	const voiceState = draftHidden ? null : VoiceRuntime.getVoiceState(connectedGuildId);
	const localSelfMute = draftHidden ? StageStartDraft.heldSelfMute : LocalVoiceState.getSelfMute();
	const localSelfDeaf = LocalVoiceState.getSelfDeaf();
	const isMobile = MobileLayout.isMobileLayout();
	if (isMobile) {
		return <MobileStudioEntries data-flx="app.user-area.mobile-studio-entries-root" />;
	}
	const isGuildMuted = voiceState?.mute ?? false;
	const isGuildDeafened = voiceState?.deaf ?? false;
	const muteReason = draftHidden ? null : VoiceRuntime.getMuteReason(voiceState);
	const isPermissionMuted = muteReason === 'permission';
	const effectiveAudioState = getEffectiveAudioState({
		selfMute: localSelfMute,
		selfDeaf: localSelfDeaf,
		serverMute: isGuildMuted || isPermissionMuted,
		serverDeaf: voiceState?.deaf,
	});
	return (
		<UserAreaInner
			user={user}
			isMuted={draftHidden ? localSelfMute || localSelfDeaf : effectiveAudioState.effectiveMute}
			isDeafened={draftHidden ? localSelfDeaf : effectiveAudioState.effectiveDeaf}
			isGuildMuted={isGuildMuted}
			isGuildDeafened={isGuildDeafened}
			isPermissionMuted={isPermissionMuted}
			muteReason={muteReason}
			data-flx="app.user-area.user-area-inner"
		/>
	);
});
