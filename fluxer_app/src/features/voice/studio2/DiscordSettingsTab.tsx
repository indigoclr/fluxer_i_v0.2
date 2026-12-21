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
	minHeight: 44,
	marginTop: 4,
	padding: '10px 16px',
	boxSizing: 'border-box',
	borderRadius: 8,
	border: '1px solid var(--background-modifier-accent)',
	background: 'var(--background-secondary)',
	color: 'var(--text-primary)',
	fontSize: 14,
};
const noteStyle: React.CSSProperties = {color: 'var(--text-secondary)', fontSize: 14, marginTop: 4, lineHeight: 1.5};

export const DiscordSettingsTab: React.FC = () => {
	const [settings, setSettings] = useState<DiscordSettings>(loadSettings);
	const [token, setToken] = useState('');
	const [guilds, setGuilds] = useState<Array<{id: string; name: string}>>([]);
	const [channels, setChannels] = useState<Array<{id: string; name: string; type: number}>>([]);
	const [connStatus, setConnStatus] = useState('未接続');
	const discordApi = async (path: string) => {
		const res = await fetch(`https://discord.com/api/v10${path}`, {headers: {Authorization: `Bot ${token}`}});
		if (!res.ok) throw new Error(`Discord API ${res.status}`);
		return res.json();
	};
	const connect = async () => {
		try {
			setConnStatus('接続中…');
			const list = (await discordApi('/users/@me/guilds')) as Array<{id: string; name: string}>;
			setGuilds(list);
			setConnStatus(`接続済み: サーバー${list.length}件（表示名で一覧）`);
			if (list[0]) {
				const ch = (await discordApi(`/guilds/${list[0].id}/channels`)) as Array<{id: string; name: string; type: number}>;
				setChannels(ch);
			}
		} catch (e) { setConnStatus(`接続失敗: ${e instanceof Error ? e.message : String(e)}`); }
	};
	const sendMessage = async (channelId: string, content: string) => {
		await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
			method: 'POST',
			headers: {Authorization: `Bot ${token}`, 'Content-Type': 'application/json'},
			body: JSON.stringify({content}),
		});
	};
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
			<div style={{marginTop: 12}} data-flx="voice.studio2.discord-settings.connect">
				<button type="button" disabled={!token} style={{minHeight: 36, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'}} onClick={() => void connect()}>Discordへ接続（サーバー・チャンネル取得）</button>
				<span style={{marginLeft: 8}}>{connStatus}</span>
				{guilds.length > 0 && <div style={noteStyle}>サーバー: {guilds.map((g) => g.name).join(' / ')}</div>}
				{channels.length > 0 && (
					<div style={noteStyle}>
						チャンネル: {channels.map((c) => `${c.type === 2 ? '🔊' : '#'}${c.name}`).join(' / ')}
						<button type="button" style={{marginLeft: 8, minHeight: 36, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'}} onClick={() => {
							const text = channels.find((c) => c.type === 0);
							if (text) void sendMessage(text.id, 'Fluxer Discordモード接続テスト');
						}}>先頭テキストチャンネルへ送信テスト</button>
					</div>
				)}
			</div>
			<div style={{marginTop: 18}} data-flx="voice.studio2.discord-settings.sections">
				{(
					[
						['サーバー', 'ボットが参加しているサーバーを表示名で一覧します'],
						['チャンネル', 'メッセージ・モデレーション・チャンネル管理を表示名で操作します'],
						['DM', '同じサーバーのユーザーへボット名義で直接送ります'],
						['ボイス', 'ボイス参加・音声送受信は未実装（次母集団）。送信源は Master OUT のみに固定'],
					] as const
				).map(([title, body]) => (
					<div
						key={title}
						style={{minHeight: 52, border: '1px solid var(--background-modifier-accent)', borderRadius: 8, background: 'var(--background-secondary)', padding: '12px 16px', marginBottom: 8}}
						data-flx={`voice.studio2.discord-settings.section.${title}`}
					>
						<strong>{title}</strong>
						<div style={noteStyle}>{body}</div>
					</div>
				))}
			</div>
		</div>
	);
};

export default DiscordSettingsTab;
