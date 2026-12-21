// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useEffect, useState} from 'react';
import {recordDebugAction, recordDebugError} from './debugLogger';
import {discordApi} from './discordApi';
import {deleteDiscordToken, loadDiscordSettings, saveDiscordToken, subscribeStudioSettings} from './studioSettings';

// Discord mode settings. Single studio profile shared with Discord mode;
// changes reflect immediately in both surfaces via subscribeStudioSettings.
// Users and channels are shown by display name, never by ID. The bot
// token can be deleted explicitly; it is never echoed into the debug log.
// Former display-only settings (bot/server display name, DM same-server
// only, receive-follow-output) were removed: they changed nothing.
// Discord voice send/receive is not implemented yet and is shown as
// 未接続; the send source stays fixed to Master OUT for when it lands,
// but nothing is being sent now.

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
const buttonStyle: React.CSSProperties = {
	minHeight: 36,
	padding: '7px 12px',
	borderRadius: 8,
	border: '1px solid var(--background-modifier-accent)',
	background: 'var(--background-secondary)',
	color: 'var(--text-primary)',
	fontSize: 13,
	fontWeight: 600,
	cursor: 'pointer',
};

export const DiscordSettingsTab: React.FC = () => {
	const [token, setTokenState] = useState(() => loadDiscordSettings().botToken);
	const [guilds, setGuilds] = useState<Array<{id: string; name: string}>>([]);
	const [channels, setChannels] = useState<Array<{id: string; name: string; type: number}>>([]);
	const [connStatus, setConnStatus] = useState('未接続');
	useEffect(
		() =>
			subscribeStudioSettings(() => {
				setTokenState(loadDiscordSettings().botToken);
			}),
		[],
	);
	const setToken = (value: string) => {
		setTokenState(value);
		if (value.trim() && !saveDiscordToken(value)) {
			setConnStatus('トークンの保存に失敗しました（プロファイルへ書き込めません）');
		}
	};
	const removeToken = () => {
		if (!window.confirm('保存済みのボットトークンを削除しますか？Discordモードも未ログインに戻ります。')) return;
		if (deleteDiscordToken()) {
			setTokenState('');
			setGuilds([]);
			setChannels([]);
			setConnStatus('未接続（トークン削除済み）');
			recordDebugAction('Discord設定: トークンを削除');
		} else {
			setConnStatus('トークンの削除に失敗しました（プロファイルへ書き込めません）');
		}
	};
	const connect = async () => {
		try {
			setConnStatus('接続中…');
			const list = (await discordApi(token, '/users/@me/guilds')) as Array<{id: string; name: string}>;
			setGuilds(list);
			setConnStatus(`接続済み: サーバー${list.length}件（表示名で一覧）`);
			recordDebugAction(`Discord設定: 接続テスト成功 サーバー${list.length}件`);
			if (list[0]) {
				const ch = (await discordApi(token, `/guilds/${list[0].id}/channels`)) as Array<{
					id: string;
					name: string;
					type: number;
				}>;
				setChannels(ch);
			}
		} catch (e) {
			setConnStatus(`接続失敗: ${e instanceof Error ? e.message : String(e)}`);
			recordDebugError('Discord設定 接続テスト', e);
		}
	};
	const sendMessage = async (channelId: string, content: string) => {
		try {
			await discordApi(token, `/channels/${channelId}/messages`, {
				method: 'POST',
				body: JSON.stringify({content}),
			});
			setConnStatus('送信テスト成功');
		} catch (e) {
			setConnStatus(`送信失敗: ${e instanceof Error ? e.message : String(e)}`);
			recordDebugError('Discord設定 送信テスト', e);
		}
	};
	return (
		<div data-flx="voice.studio2.discord-settings">
			<div
				style={{minHeight: 40, display: 'flex', alignItems: 'center', fontWeight: 700}}
				data-flx="voice.studio2.discord-settings.voice-state"
			>
				Discordボイス: 未接続（音声送受信は未実装。送信源はMaster OUTのみに固定され、現在は何も送信されていません）
			</div>
			<label style={fieldStyle} data-flx="voice.studio2.discord-settings.token">
				ボットトークン
				<input
					type="password"
					style={inputStyle}
					value={token}
					autoComplete="off"
					placeholder="保存されます（ポータブルフォルダ内プロファイル）"
					onChange={(event) => setToken(event.target.value)}
				/>
				<span style={noteStyle}>
					{token
						? '保存済み（Discordモードと共有・変更は即時反映・次回起動時も保持）'
						: '未入力。入力すると自動保存され、Discordモードでも使われます。'}
				</span>
			</label>
			{token && (
				<div style={{marginBottom: 14}} data-flx="voice.studio2.discord-settings.token-delete">
					<button type="button" style={buttonStyle} onClick={removeToken}>
						トークンを削除
					</button>
					<span style={{...noteStyle, marginLeft: 8}}>削除するとDiscordモードも未ログインに戻ります。</span>
				</div>
			)}
			<div style={{marginTop: 12}} data-flx="voice.studio2.discord-settings.connect">
				{token && (
					<button type="button" style={buttonStyle} onClick={() => void connect()}>
						Discordへ接続（サーバー・チャンネル取得）
					</button>
				)}
				<span style={{marginLeft: 8}}>{connStatus}</span>
				{guilds.length > 0 && <div style={noteStyle}>サーバー: {guilds.map((g) => g.name).join(' / ')}</div>}
				{channels.length > 0 && (
					<div style={noteStyle}>
						チャンネル: {channels.map((c) => `${c.type === 2 ? '🔊' : '#'}${c.name}`).join(' / ')}
						<button
							type="button"
							style={{...buttonStyle, marginLeft: 8}}
							onClick={() => {
								const text = channels.find((c) => c.type === 0);
								if (text) void sendMessage(text.id, 'Fluxer Discordモード接続テスト');
							}}
						>
							先頭テキストチャンネルへ送信テスト
						</button>
					</div>
				)}
			</div>
			<div style={{marginTop: 18}} data-flx="voice.studio2.discord-settings.sections">
				{(
					[
						['サーバー', 'ボットが参加しているサーバーを表示名で一覧します'],
						['チャンネル', 'メッセージ・モデレーション・チャンネル管理を表示名で操作します（右クリックメニュー）'],
						['DM', '同じサーバーのユーザーへボット名義で直接送ります'],
						['ボイス', '未接続（ボイス参加・音声送受信は未実装）。メンバー移動・サーバーミュートは右クリックから操作できます'],
					] as const
				).map(([title, body]) => (
					<div
						key={title}
						style={{
							minHeight: 52,
							border: '1px solid var(--background-modifier-accent)',
							borderRadius: 8,
							background: 'var(--background-secondary)',
							padding: '12px 16px',
							marginBottom: 8,
						}}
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
