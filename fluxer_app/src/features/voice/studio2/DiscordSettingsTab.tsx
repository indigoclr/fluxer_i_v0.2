// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useEffect, useState} from 'react';

// Discord mode settings. Self-contained UI sharing the single studio profile
// in localStorage with StudioPanel. Users and channels are shown by display
// name, never by ID. Secrets (bot token) are never persisted or echoed back:
// the token field is write-only and kept in memory for this session only.

const STUDIO_PROFILE_STORAGE_KEY = 'studio2-profile-v1';

interface DiscordSettings {
	botDisplayName: string;
	serverDisplayName: string;
	dmSameServerOnly: boolean;
	receiveFollowOutputDevice: boolean;
}

const defaultSettings = (): DiscordSettings => ({
	botDisplayName: '',
	serverDisplayName: '',
	dmSameServerOnly: true,
	receiveFollowOutputDevice: true,
});

function loadSettings(): DiscordSettings {
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		if (!raw) return defaultSettings();
		const parsed = JSON.parse(raw) as {discord?: Partial<DiscordSettings>};
		return {...defaultSettings(), ...(parsed.discord ?? {})};
	} catch {
		return defaultSettings();
	}
}

function saveSettings(settings: DiscordSettings): void {
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		const profile = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
		profile.discord = settings;
		window.localStorage.setItem(STUDIO_PROFILE_STORAGE_KEY, JSON.stringify(profile));
	} catch {
		// Storage unavailable: settings keep working in-memory.
	}
}

const fieldStyle: React.CSSProperties = {display: 'block', marginBottom: 14, maxWidth: 480};
const inputStyle: React.CSSProperties = {
	display: 'block',
	width: '100%',
	height: 34,
	marginTop: 4,
	padding: '0 10px',
	boxSizing: 'border-box',
	borderRadius: 6,
	border: '1px solid rgba(128,128,128,0.45)',
	background: 'transparent',
	color: 'inherit',
	fontSize: 14,
};
const noteStyle: React.CSSProperties = {color: '#9a9aa0', fontSize: 12, marginTop: 4, lineHeight: 1.5};

export const DiscordSettingsTab: React.FC = () => {
	const [settings, setSettings] = useState<DiscordSettings>(loadSettings);
	const [token, setToken] = useState('');
	useEffect(() => {
		saveSettings(settings);
	}, [settings]);
	const set = (patch: Partial<DiscordSettings>) => setSettings((prev) => ({...prev, ...patch}));
	return (
		<div data-flx="voice.studio2.discord-settings">
			<div
				style={{
					height: 40,
					minHeight: 40,
					overflow: 'hidden',
					display: 'flex',
					alignItems: 'center',
					fontWeight: 700,
				}}
				data-flx="voice.studio2.discord-settings.master-out"
			>
				Discord 送信は Master OUT のみ（変更不可）
			</div>
			<label style={fieldStyle} data-flx="voice.studio2.discord-settings.bot-name">
				ボット表示名
				<input
					type="text"
					style={inputStyle}
					value={settings.botDisplayName}
					placeholder="表示名で指定（ID は使いません）"
					onChange={(event) => set({botDisplayName: event.target.value})}
				/>
				<span style={noteStyle}>DM はボット名義で送られます。ユーザーとチャンネルは表示名で示します。</span>
			</label>
			<label style={fieldStyle} data-flx="voice.studio2.discord-settings.server-name">
				サーバー表示名
				<input
					type="text"
					style={inputStyle}
					value={settings.serverDisplayName}
					placeholder="ボットが参加しているサーバーの表示名"
					onChange={(event) => set({serverDisplayName: event.target.value})}
				/>
			</label>
			<label style={fieldStyle} data-flx="voice.studio2.discord-settings.token">
				ボットトークン
				<input
					type="password"
					style={inputStyle}
					value={token}
					autoComplete="off"
					placeholder="秘密情報のため保存・表示しません"
					onChange={(event) => setToken(event.target.value)}
				/>
				<span style={noteStyle}>
					{token ? '入力済み（この画面を離れると消えます）' : '未入力。トークンはプロファイルにもデバッグログにも書きません。'}
				</span>
			</label>
			<label style={{...fieldStyle, display: 'flex', gap: 8, alignItems: 'flex-start'}}>
				<input
					type="checkbox"
					checked={settings.dmSameServerOnly}
					onChange={(event) => set({dmSameServerOnly: event.target.checked})}
					data-flx="voice.studio2.discord-settings.dm-same-server"
				/>
				<span>
					DM は同じサーバーのユーザーへ直接送る
					<span style={{...noteStyle, display: 'block'}}>
						同じサーバーに参加しているユーザーへ、ボット名義で DM できます。
					</span>
				</span>
			</label>
			<label style={{...fieldStyle, display: 'flex', gap: 8, alignItems: 'flex-start'}}>
				<input
					type="checkbox"
					checked={settings.receiveFollowOutputDevice}
					onChange={(event) => set({receiveFollowOutputDevice: event.target.checked})}
					data-flx="voice.studio2.discord-settings.receive-follow-output"
				/>
				<span>
					Discord 受信は標準の再生デバイスで再生し、出力切替に追随する
					<span style={{...noteStyle, display: 'block'}}>再生中に出力を切り替えたら、再生先も切り替わります。</span>
				</span>
			</label>
		</div>
	);
};

export default DiscordSettingsTab;
