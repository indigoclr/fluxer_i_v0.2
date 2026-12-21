// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useCallback, useEffect, useState} from 'react';
import Modal from '@app/features/ui/state/Modal';
import {discordApi} from './discordApi';
import {loadStudioProfile, updateStudioProfile} from './engine';

// Discord mode screen (CHECKLIST: モード自体の画面になる。設定画面止まりで
// ない). Server rail / channel list / chat / member list, display names
// only (never IDs), right-click menus, Esc/close returns to the main
// screen. The bot token is shared with Discord settings via the single studio
// profile (portable data folder) and auto-connects on open.

interface Guild {
	id: string;
	name: string;
	icon?: string | null;
}
interface Channel {
	id: string;
	name: string;
	type: number;
}
interface Member {
	user: {id: string; username: string; global_name?: string | null};
	nick?: string | null;
}
interface Message {
	id: string;
	content: string;
	author: {username: string; global_name?: string | null};
}

const displayNameOf = (m: Member): string => m.nick || m.user.global_name || m.user.username;

function loadSavedToken(): string {
	const parsed = loadStudioProfile() as {discord?: {botToken?: string}};
	return parsed.discord?.botToken ?? '';
}
function saveToken(token: string): void {
	// Persisted in the single portable profile; opening Discord mode never
	// asks for the token again once saved.
	updateStudioProfile((profile) => {
		profile.discord = {...((profile.discord as Record<string, unknown>) ?? {}), botToken: token};
	});
}

export const DiscordMode: React.FC<{onClose: () => void; onOpenSettings: () => void}> = ({onClose, onOpenSettings}) => {
	const [token, setTokenState] = useState(loadSavedToken);
	const setToken = (v: string) => { setTokenState(v); saveToken(v); };
	const [guilds, setGuilds] = useState<Array<Guild>>([]);
	const [guildId, setGuildId] = useState<string | null>(null);
	const [channels, setChannels] = useState<Array<Channel>>([]);
	const [channelId, setChannelId] = useState<string | null>(null);
	const [members, setMembers] = useState<Array<Member>>([]);
	const [messages, setMessages] = useState<Array<Message>>([]);
	const [draft, setDraft] = useState('');
	const [dmName, setDmName] = useState<string | null>(null);
	const [voiceChannelName, setVoiceChannelName] = useState<string | null>(null);
	const [status, setStatus] = useState('未ログイン（ボットトークンで接続。表示名で表示します）');
	const [menu, setMenu] = useState<{x: number; y: number; items: Array<{label: string; run: () => void}>} | null>(null);

	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			// Settings opened from Discord mode sits above it (modal z-index);
			// Esc there closes settings only, never the mode underneath.
			if (e.key === 'Escape' && !Modal.hasModalOfModalType('user-settings')) onClose();
		};
		window.addEventListener('keydown', key);
		return () => window.removeEventListener('keydown', key);
	}, [onClose]);

	const api = useCallback(
		(path: string, init?: {method?: string; body?: string}) => discordApi(token, path, init),
		[token],
	);

	const loadGuild = useCallback(
		async (id: string) => {
			setGuildId(id);
			let ch: Array<Channel & {position?: number}>;
			try {
				ch = ((await api(`/guilds/${id}/channels`)) as Array<Channel & {position?: number}>)
					.filter((c) => c.type === 0 || c.type === 2 || c.type === 5)
					.slice()
					.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
			} catch (e) {
				setStatus(`チャンネル取得失敗: ${e instanceof Error ? e.message : String(e)}`);
				return;
			}
			setChannels(ch);
			const firstText = ch.find((c) => c.type === 0);
			setChannelId(firstText?.id ?? null);
			try {
				setMembers((await api(`/guilds/${id}/members?limit=100`)) as Array<Member>);
			} catch {
				setMembers([]);
			}
			if (firstText) {
				try {
					setMessages((await api(`/channels/${firstText.id}/messages?limit=50`)) as Array<Message>);
				} catch (e) {
					setStatus(`履歴取得失敗: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
		},
		[api],
	);

	const connect = async () => {
		try {
			setStatus('接続中…');
			const list = (await api('/users/@me/guilds')) as Array<Guild>;
			setGuilds(list);
			setStatus(`接続済み: サーバー${list.length}件`);
			if (list[0]) await loadGuild(list[0].id);
		} catch (e) {
			setStatus(`接続失敗: ${e instanceof Error ? e.message : String(e)}`);
		}
	};

	useEffect(() => {
		if (token.trim() && guilds.length === 0) void connect();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const openChannel = async (c: Channel) => {
		if (c.type === 2) {
			// 通話表示: voice channel opens the call panel (display names).
			// Discord voice transport itself remains separated; sending
			// source stays Master OUT only.
			setVoiceChannelName(c.name);
			setDmName(null);
			setStatus(`通話「${c.name}」を表示中（送信源はMaster OUTのみ）`);
			return;
		}
		setVoiceChannelName(null);
		setDmName(null);
		setChannelId(c.id);
		try {
			setMessages((await api(`/channels/${c.id}/messages?limit=50`)) as Array<Message>);
		} catch (e) {
			setStatus(`履歴取得失敗: ${e instanceof Error ? e.message : String(e)}`);
		}
	};

	// DM欄クリックでDMチャットへ遷移する: create/open the DM channel via
	// the bot API and show its chat (display name only, never ID in UI).
	const openDm = async (member: Member) => {
		try {
			const dm = (await api('/users/@me/channels', {
				method: 'POST',
				body: JSON.stringify({recipient_id: member.user.id}),
			})) as {id: string};
			setVoiceChannelName(null);
			setDmName(displayNameOf(member));
			setChannelId(dm.id);
			setMessages((await api(`/channels/${dm.id}/messages?limit=50`)) as Array<Message>);
			setStatus(`DM「${displayNameOf(member)}」のチャットを表示中`);
		} catch (e) {
			setStatus(`DM遷移失敗: ${e instanceof Error ? e.message : String(e)}`);
		}
	};

	const send = async () => {
		if (!channelId || !draft.trim()) return;
		try {
			await api(`/channels/${channelId}/messages`, {method: 'POST', body: JSON.stringify({content: draft})});
			setDraft('');
			setMessages((await api(`/channels/${channelId}/messages?limit=50`)) as Array<Message>);
		} catch (e) {
			setStatus(`送信失敗: ${e instanceof Error ? e.message : String(e)}`);
		}
	};

	// New messages: poll the open channel (bot REST has no gateway here).
	useEffect(() => {
		if (!channelId || !token.trim()) return;
		const timer = window.setInterval(() => {
			void api(`/channels/${channelId}/messages?limit=50`)
				.then((list) => setMessages(list as Array<Message>))
				.catch(() => { /* transient poll failure: keep current view */ });
		}, 5000);
		return () => window.clearInterval(timer);
	}, [api, channelId, token]);

	const disconnect = () => {
		setGuilds([]); setGuildId(null); setChannels([]); setChannelId(null);
		setMembers([]); setMessages([]); setDmName(null); setVoiceChannelName(null);
		setStatus('切断済み（トークンは保存されたままです）');
	};

	const context = (e: React.MouseEvent, items: Array<{label: string; run: () => void}>) => {
		e.preventDefault();
		setMenu({x: e.clientX, y: e.clientY, items});
	};

	const guild = guilds.find((g) => g.id === guildId);
	const channel = channels.find((c) => c.id === channelId);

	return (
		<div
			role="dialog"
			aria-label="Discordモード"
			style={{position: 'fixed', top: 'var(--native-titlebar-height, 32px)', left: 0, right: 0, bottom: 0, zIndex: 900, display: 'flex', background: 'var(--background-primary, #121214)', color: 'var(--text-primary)'}}
			onClick={() => setMenu(null)}
			data-flx="discord.mode"
		>
			{/* server rail */}
			<nav aria-label="サーバー" style={{width: 72, flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: '12px 0', background: 'var(--background-tertiary, #1e1f22)', overflowY: 'auto'}} data-flx="discord.mode.rail">
				{guilds.map((g) => (
					<button
						key={g.id}
						type="button"
						title={g.name}
						aria-label={`サーバー ${g.name}`}
						aria-pressed={g.id === guildId}
						onClick={() => void loadGuild(g.id)}
						onContextMenu={(e) =>
							context(e, [
								{label: '開く', run: () => void loadGuild(g.id)},
								{label: '更新', run: () => void loadGuild(g.id)},
								{label: 'Discord設定', run: onOpenSettings},
							])
						}
						style={{width: 48, height: 48, borderRadius: g.id === guildId ? 16 : 24, border: 'none', cursor: 'pointer', background: 'var(--background-secondary)', color: 'inherit', fontWeight: 700, flex: 'none'}}
						data-flx="discord.mode.rail.guild"
					>
						{g.name.slice(0, 2)}
					</button>
				))}
				{guilds.length === 0 && <span style={{fontSize: 11, color: 'var(--text-secondary)', writingMode: 'vertical-rl'}}>未ログイン</span>}
			</nav>
			{/* channel list + user panel */}
			<div style={{width: 240, flex: 'none', display: 'flex', flexDirection: 'column', background: 'var(--background-secondary, #2b2d31)'}} data-flx="discord.mode.channels">
				<div style={{height: 48, minHeight: 48, display: 'flex', alignItems: 'center', padding: '0 16px', fontWeight: 700, borderBottom: '1px solid var(--background-modifier-accent)', overflow: 'hidden', whiteSpace: 'nowrap'}}>
					{guild?.name ?? 'Discordモード'}
				</div>
				<div style={{flex: 1, overflowY: 'auto', padding: 8}}>
					{channels.map((c) => (
						<button
							key={c.id}
							type="button"
							aria-pressed={c.id === channelId}
							onClick={() => void openChannel(c)}
							onContextMenu={(e) =>
								context(e, [
									{label: '開く', run: () => void openChannel(c)},
									])
							}
							style={{display: 'block', width: '100%', textAlign: 'left', padding: '6px 8px', borderRadius: 4, border: 'none', cursor: 'pointer', background: c.id === channelId ? 'var(--background-modifier-selected, rgba(255,255,255,0.08))' : 'transparent', color: 'inherit'}}
							data-flx="discord.mode.channels.channel"
						>
							{c.type === 2 ? '🔊 ' : '# '}
							{c.name}
						</button>
					))}
					{channels.length === 0 && <div style={{color: 'var(--text-secondary)', fontSize: 13, padding: 8}}>接続するとチャンネルが表示名で並びます</div>}
				</div>
				<div style={{height: 52, minHeight: 52, display: 'flex', alignItems: 'center', gap: 8, padding: '0 8px', background: 'var(--background-tertiary, #232428)'}} data-flx="discord.mode.user-panel">
					<span style={{flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', fontWeight: 600}}>Discordモード</span>
					<button type="button" aria-label="Discord設定" title="Discord設定" onClick={onOpenSettings} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}} data-flx="discord.mode.user-panel.settings">
						⚙
					</button>
					<button type="button" aria-label="Discordモードを閉じる" title="閉じる (Esc)" onClick={onClose} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}} data-flx="discord.mode.close">
						✕
					</button>
				</div>
			</div>
			{/* chat */}
			<main style={{flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column'}} data-flx="discord.mode.chat">
				<div style={{height: 48, minHeight: 48, display: 'flex', alignItems: 'center', gap: 8, padding: '0 16px', borderBottom: '1px solid var(--background-modifier-accent)'}}>
					<strong>{voiceChannelName ? `通話: ${voiceChannelName}` : dmName ? `チャット: ${dmName}` : channel ? `# ${channel.name}` : 'Discordモード'}</strong>
					<span style={{color: 'var(--text-secondary)', fontSize: 13, overflow: 'hidden', whiteSpace: 'nowrap'}}>{status}</span>
				</div>
				{(
					<div style={{display: 'flex', gap: 8, padding: 16, alignItems: 'center'}}>
						<input type="password" aria-label="ボットトークン" placeholder="ボットトークン（保存され、Discord設定と共有）" value={token} autoComplete="off" onChange={(e) => setToken(e.target.value)} style={{flex: 1, minHeight: 40, padding: '8px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'inherit'}} />
						<button type="button" disabled={!token} onClick={() => void connect()} style={{minHeight: 40, padding: '8px 16px', borderRadius: 8, border: 'none', cursor: 'pointer', background: 'var(--brand-primary, #5865f2)', color: '#fff', fontWeight: 700}}>
							{guilds.length === 0 ? '接続' : '再接続'}
						</button>
						{guilds.length > 0 && (
							<button type="button" onClick={disconnect} style={{minHeight: 40, padding: '8px 16px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: 'transparent', color: 'inherit', fontWeight: 700}}>
								切断
							</button>
						)}
					</div>
				)}
				{voiceChannelName && (
					<div style={{padding: 16, borderBottom: '1px solid var(--background-modifier-accent)'}} data-flx="discord.mode.call-panel">
						<strong>通話: {voiceChannelName}</strong>
						<div style={{color: 'var(--text-secondary)', fontSize: 13}}>参加者は表示名で表示します。送信源はMaster OUTのみ（変更不可）。チャットは左のテキストチャンネル／メンバーDMから開けます。</div>
						<div style={{display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap'}}>
							{members.slice(0, 12).map((m) => (
								<button key={m.user.id} type="button" onClick={() => void openDm(m)} style={{padding: '6px 10px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'inherit', cursor: 'pointer'}} data-flx="discord.mode.call-panel.member">
									{displayNameOf(m)}
								</button>
							))}
						</div>
					</div>
				)}
				<div style={{flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12}}>
					{[...messages].reverse().map((m) => (
						<div
							key={m.id}
							onContextMenu={(e) =>
								context(e, [
									{label: 'コピー', run: () => void navigator.clipboard?.writeText(m.content)},
									])
							}
							data-flx="discord.mode.chat.message"
						>
							<strong>{m.author.global_name || m.author.username}</strong>
							<div>{m.content}</div>
						</div>
					))}
				</div>
				<div style={{padding: 16, paddingTop: 0}}>
					<input
						aria-label="メッセージ"
						placeholder={channel ? `#${channel.name} へメッセージを送信` : '接続後に送信できます'}
						value={draft}
						disabled={!channelId}
						onChange={(e) => setDraft(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Enter') void send();
						}}
						style={{width: '100%', boxSizing: 'border-box', minHeight: 44, padding: '10px 16px', borderRadius: 8, border: 'none', background: 'var(--background-secondary)', color: 'inherit'}}
					/>
				</div>
			</main>
			{/* members */}
			<aside aria-label="メンバー" style={{width: 232, flex: 'none', background: 'var(--background-secondary, #2b2d31)', overflowY: 'auto', padding: 8}} data-flx="discord.mode.members">
				<div style={{fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', padding: '8px 8px 4px'}}>メンバー — {members.length}</div>
				{members.map((m) => (
					<button
						key={m.user.id}
						type="button"
						title={`${displayNameOf(m)} とのDMチャットを開く`}
						onClick={() => void openDm(m)}
						onContextMenu={(e) =>
							context(e, [
								{label: 'DMチャットを開く', run: () => void openDm(m)},
							])
						}
						style={{display: 'block', width: '100%', textAlign: 'left', padding: '6px 8px', borderRadius: 4, border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer'}}
						data-flx="discord.mode.members.member"
					>
						{displayNameOf(m)}
					</button>
				))}
				{members.length === 0 && <div style={{color: 'var(--text-secondary)', fontSize: 13, padding: 8}}>接続するとメンバーが表示名で並びます</div>}
			</aside>
			{menu && (
				<div role="menu" style={{position: 'fixed', left: menu.x, top: menu.y, zIndex: 1000, minWidth: 180, padding: 6, borderRadius: 8, background: 'var(--background-floating, #111214)', boxShadow: '0 8px 24px rgba(0,0,0,0.4)'}} data-flx="discord.mode.context-menu">
					{menu.items.map((item) => (
						<button key={item.label} type="button" role="menuitem" onClick={() => {item.run(); setMenu(null);}} style={{display: 'block', width: '100%', textAlign: 'left', padding: '6px 8px', border: 'none', borderRadius: 4, background: 'transparent', color: 'inherit', cursor: 'pointer'}}>
							{item.label}
						</button>
					))}
				</div>
			)}
		</div>
	);
};

export default DiscordMode;
