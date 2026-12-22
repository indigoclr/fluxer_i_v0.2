// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import Modal from '@app/features/ui/state/Modal';
import MediaEngine, {useMediaEngineVersion} from '@app/features/voice/engine/MediaEngineFacade';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import Keybind from '@app/features/input/state/InputKeybind';
import {sortChannelsForOrdering} from '@fluxer/schema/src/domains/channel/GuildChannelOrdering';
import {observer} from 'mobx-react-lite';
import {installDebugActionRecorder, recordDebugAction, recordDebugError} from './debugLogger';
import {
	banMember,
	createChannelInvite,
	createGuildChannel,
	deleteChannel,
	discordApi,
	editChannel,
	kickMember,
	moveMemberToVoiceChannel,
	setChannelSlowmode,
	setMemberRole,
	setMemberServerDeafen,
	setMemberServerMute,
	timeoutMember,
} from './discordApi';
import {
	applyReactionToggle,
	avatarUrlOf,
	clampDiscordSidebarWidth,
	dedupeDmUsers,
	discordMessageLink,
	discordThreadListPaths,
	formatDiscordTimestamp,
	groupMembersByHoistRole,
	isDiscordAuthFailure,
	mergeDiscordThreads,
	messageActionsFor,
	normalizeDiscordToken,
	parseDiscordChannelLink,
	parseDiscordMarkdown,
	shouldShowDiscordTokenEntry,
	type DiscordBlock,
	type DiscordDmUser,
	type DiscordInlineNode,
	type DiscordMentionLookup,
} from './discordUiCore.mjs';
import {
	SPEAKER_MUTE_EXPLANATION,
	SPEAKER_MUTE_LABEL,
	USER_VOLUME_MAX_PERCENT,
	USER_VOLUME_MIN_PERCENT,
	selfSpeakerMuteButtonLabel,
	serverSpeakerMuteMenuLabel,
	speakerMuteBadgeLabel,
	userVolumeOf,
} from './callUiCore.mjs';
import {
	connectDiscordVoiceGateway,
	disconnectDiscordVoice,
	getDiscordUserVolumes,
	getDiscordVoiceState,
	joinDiscordVoice,
	leaveDiscordVoice,
	setDiscordUserVolume,
	setDiscordVoiceSelfState,
	subscribeDiscordUserVolumes,
	subscribeDiscordVoice,
	type DiscordVoiceState,
} from './discordVoice';
import {loadStudioProfile, updateStudioProfile} from './engine';
import {
	loadDiscordSettings,
	loadDiscordTokenDiagnostics,
	saveDiscordSidebarWidth,
	saveDiscordToken,
	subscribeStudioSettings,
} from './studioSettings';
import {menuPlacement, STUDIO_Z} from './sheetCore.mjs';

// Discord mode screen (CHECKLIST: モード自体の画面になる。設定画面止まりで
// ない). Server rail / channel list / chat / member list, display names
// only (never IDs), right-click menus, Esc/close returns to the main
// screen. The bot token is shared with Discord settings via the single studio
// profile (portable data folder) and auto-connects on open.
//
// Real-device NG fixes (2026-12-21): rendered through a body portal
// (inside UserArea it was confined to that stacking context, hidden by
// split-view visibility, and inert under modals); personal memo entry;
// every channel type reachable (category headers, stage, forum/media
// threads); stale-response race guard; voice channels open a full call
// screen instead of a strip above the previous chat; share state is
// derived from the real publish state and share can be started/stopped
// and confirmed here; IME composition Enter does not send.
//
// io追加次指示 (2026-12-21 23:11 JST): ログイン保持 / UI Fluxer準拠 /
// DM可能ユーザー一覧. Root causes: the whole session lived in component
// state and UserArea unmounts this screen on close, so reopening always
// restarted from 未ログイン; token save failures were silent and the
// token was never trimmed. The session now lives in a module store that
// survives close/reopen (and fullscreen unmount), the token is trimmed
// and save failure is surfaced. Chat renders Discord/Fluxer notation
// (markdown, line breaks, mentions, emoji, embeds, attachments, avatar,
// timestamp, author grouping); channel order is Fluxer's own
// sortChannelsForOrdering; the member column groups by hoisted role;
// DM-able users from every guild aggregate into the friends column
// (rail home, the Fluxer フレンド欄 position) with existing DMs.
//
// 14保留未閉 (2026-12-21 23:13 JST): チャット機能Fluxer準拠（編集・
// コピー等）. Messages previously had a single コピー context item and
// the desktop proxy accepted GET/POST only, so edit/delete/reaction/
// pin were impossible. Now: hover action bar + context menu in Fluxer
// order (reaction, reply, thread, edit own, pin, suppress embeds,
// delete, copy link/text, speak, copy ID), inline edit (Enter/Esc,
// ↑ edits last own), reply banner + message_reference, reaction chips
// + emoji picker, pinned marker. Forward/crosspost/bookmark/
// markUnread/report/debug have no Discord bot-REST equivalent and are
// separated in the correspondence table, never faked.

interface ForumTag {
	id: string;
	name: string;
	emoji_id?: string | null;
	emoji_name?: string | null;
	moderated?: boolean;
}
interface Guild {
	id: string;
	name: string;
	icon?: string | null;
}
interface Channel {
	id: string;
	name: string;
	type: number;
	position?: number;
	parent_id?: string | null;
	guild_id?: string;
	thread_metadata?: {
		archived?: boolean;
		archive_timestamp?: string;
		create_timestamp?: string | null;
		locked?: boolean;
		auto_archive_duration?: number;
	};
	last_message_id?: string | null;
	topic?: string | null;
	rate_limit_per_user?: number;
	message_count?: number;
	member_count?: number;
	total_message_sent?: number;
	flags?: number;
	owner_id?: string;
	applied_tags?: Array<string>;
	available_tags?: Array<ForumTag>;
	default_sort_order?: number | null;
	default_forum_layout?: number;
}
interface DiscordUser {
	id: string;
	username: string;
	global_name?: string | null;
	avatar?: string | null;
	bot?: boolean;
	discriminator?: string;
	accent_color?: number | null;
	banner?: string | null;
	public_flags?: number;
}
interface Member {
	user: DiscordUser;
	nick?: string | null;
	roles?: Array<string>;
	mute?: boolean;
	deaf?: boolean;
	communication_disabled_until?: string | null;
	joined_at?: string;
	premium_since?: string | null;
}
interface Role {
	id: string;
	name: string;
	position?: number;
	hoist?: boolean;
	color?: number;
}
interface Embed {
	title?: string;
	description?: string;
	url?: string;
	color?: number;
	author?: {name?: string; icon_url?: string};
	fields?: Array<{name: string; value: string; inline?: boolean}>;
	image?: {url: string};
	thumbnail?: {url: string};
	video?: {url?: string; width?: number; height?: number};
	provider?: {name?: string; url?: string};
	footer?: {text?: string; icon_url?: string};
	timestamp?: string;
}
interface Attachment {
	id: string;
	filename: string;
	url: string;
	content_type?: string;
	width?: number;
	height?: number;
	size?: number;
}
interface MessageComponent {type: number; label?: string; url?: string; custom_id?: string; disabled?: boolean; style?: number; content?: string; components?: Array<MessageComponent>; options?: Array<{label: string; description?: string}>; emoji?: {name?: string}}
interface Message {
	id: string;
	type?: number;
	content: string;
	author: DiscordUser;
	timestamp?: string;
	edited_timestamp?: string | null;
	embeds?: Array<Embed>;
	attachments?: Array<Attachment>;
	mentions?: Array<DiscordUser>;
	mention_roles?: Array<string>;
	referenced_message?: Message | null;
	sticker_items?: Array<{id: string; name: string}>;
	pinned?: boolean;
	flags?: number;
	reactions?: Array<{emoji: {name: string; id?: string | null}; count: number; me: boolean}>;
	components?: Array<MessageComponent>;
	poll?: {question?: {text?: string}; answers?: Array<{answer_id?: number; poll_media?: {text?: string}}>; results?: {answer_counts?: Array<{id: number; count: number}>}; expiry?: string | null};
	message_snapshots?: Array<{message: Message}>;
	thread?: Channel;
	interaction_metadata?: {name?: string; user?: DiscordUser};
	webhook_id?: string;
	call?: {participants?: Array<string>; ended_timestamp?: string | null};
	activity?: {type?: number; party_id?: string};
	application?: {name?: string};
}
interface DmConversation {
	id: string;
	type: number;
	recipients?: Array<DiscordUser>;
}

const displayNameOf = (m: {user: DiscordUser; nick?: string | null}): string =>
	m.nick || m.user.global_name || m.user.username;
const userDisplayName = (u: DiscordUser): string => u.global_name || u.username;

// Discord channel types shown in the list. Dropping category/stage/
// forum/media made those channels simply inaccessible.
const CHANNEL_TYPE = {
	TEXT: 0,
	VOICE: 2,
	CATEGORY: 4,
	ANNOUNCEMENT: 5,
	PUBLIC_THREAD: 11,
	PRIVATE_THREAD: 12,
	STAGE: 13,
	FORUM: 15,
	MEDIA: 16,
} as const;
const LISTED_CHANNEL_TYPES: ReadonlySet<number> = new Set(Object.values(CHANNEL_TYPE));
const isVoiceLikeType = (type: number): boolean => type === CHANNEL_TYPE.VOICE || type === CHANNEL_TYPE.STAGE;
const isForumLikeType = (type: number): boolean => type === CHANNEL_TYPE.FORUM || type === CHANNEL_TYPE.MEDIA;
const isThreadType = (type: number): boolean =>
	type === CHANNEL_TYPE.PUBLIC_THREAD || type === CHANNEL_TYPE.PRIVATE_THREAD;
const channelGlyph = (type: number): string =>
	isVoiceLikeType(type) ? '🔊 ' : isForumLikeType(type) || isThreadType(type) ? '💬 ' : '# ';

type DiscordView =
	| {kind: 'chat'}
	| {kind: 'call'; channelName: string; channelId: string; guildId: string}
	| {kind: 'memo'}
	| {
			kind: 'threads';
			forumId: string;
			forumName: string;
			topic?: string | null;
			availableTags: Array<ForumTag>;
			defaultSortOrder?: number | null;
			defaultForumLayout?: number;
			threads: Array<Channel>;
	  };

// Session store outside the component: UserArea unmounts DiscordMode on
// close (and Fluxer fullscreen can unmount it too), so component state
// alone always fell back to 未ログイン. Everything needed to restore
// the logged-in screen lives here; the token itself stays in the single
// portable profile.
interface DiscordSession {
	connected: boolean;
	guilds: Array<Guild>;
	guildId: string | null;
	channels: Array<Channel>;
	channelId: string | null;
	members: Array<Member>;
	roles: Array<Role>;
	messages: Array<Message>;
	dmName: string | null;
	view: DiscordView;
	status: string;
	homeSelected: boolean;
	dmUsers: Array<DiscordDmUser>;
	dmConversations: Array<DmConversation>;
	selfId: string | null;
	selfUser: DiscordUser | null;
}
const discordSession: DiscordSession = {
	connected: false,
	guilds: [],
	guildId: null,
	channels: [],
	channelId: null,
	members: [],
	roles: [],
	messages: [],
	dmName: null,
	view: {kind: 'chat'},
	status: '未ログイン（ボットトークンで接続。表示名で表示します）',
	homeSelected: false,
	dmUsers: [],
	dmConversations: [],
	selfId: null,
	selfUser: null,
};

function loadSavedToken(): string {
	// Already normalized (prefix/quotes/whitespace stripped, corrupted
	// saved value self-healed) by studioSettings.
	return loadDiscordSettings().botToken;
}
function saveToken(token: string): boolean {
	// Persisted in the single portable profile and broadcast to every
	// open surface (settings reflects immediately, and vice versa).
	return saveDiscordToken(token);
}
function loadPersonalMemo(): string {
	const parsed = loadStudioProfile() as {personalMemo?: unknown};
	return typeof parsed.personalMemo === 'string' ? parsed.personalMemo : '';
}

// --- Fluxer/Discord notation rendering (chat column) ---

const SpoilerSpan: React.FC<{children: React.ReactNode}> = ({children}) => {
	const [revealed, setRevealed] = useState(false);
	return (
		<span
			role="button"
			tabIndex={0}
			aria-label={revealed ? undefined : 'スポイラーを表示'}
			onClick={() => setRevealed(true)}
			style={{
				borderRadius: 4,
				padding: '0 2px',
				cursor: revealed ? 'text' : 'pointer',
				background: revealed ? 'var(--background-modifier-selected)' : 'color-mix(in srgb, currentColor 16%, transparent)',
				color: revealed ? 'inherit' : 'transparent',
				userSelect: revealed ? 'text' : 'none',
			}}
			data-flx="discord.mode.chat.spoiler"
		>
			{children}
		</span>
	);
};

type ChannelLinkHandler = (channelId: string, guildId: string | null) => void;

// Visible mouseover for every clickable link in chat (build34 NG:
// チャンネルリンクのマウスオーバーが分からない). Inline styles have no
// :hover, so hover/focus state drives background + underline; title
// carries the destination as a tooltip.
const HoverAnchor: React.FC<{
	href: string;
	title: string;
	dataFlx: string;
	style?: React.CSSProperties;
	target?: string;
	onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
	children: React.ReactNode;
}> = ({href, title, dataFlx, style, target, onClick, children}) => {
	const [hovered, setHovered] = useState(false);
	return (
		<a
			href={href}
			title={title}
			target={target}
			rel={target === '_blank' ? 'noreferrer' : undefined}
			onClick={onClick}
			onMouseEnter={() => setHovered(true)}
			onMouseLeave={() => setHovered(false)}
			onFocus={() => setHovered(true)}
			onBlur={() => setHovered(false)}
			style={{
				color: 'var(--text-link)',
				cursor: 'pointer',
				borderRadius: 3,
				padding: '0 1px',
				transition: 'background 80ms ease',
				...style,
				background: hovered ? 'var(--background-modifier-hover)' : (style?.background ?? 'transparent'),
				textDecoration: hovered ? 'underline' : 'none',
			}}
			data-flx={dataFlx}
		>
			{children}
		</a>
	);
};

const HoverMentionButton: React.FC<{
	title: string;
	onClick: () => void;
	children: React.ReactNode;
}> = ({title, onClick, children}) => {
	const [hovered, setHovered] = useState(false);
	return (
		<button
			type="button"
			title={title}
			onClick={onClick}
			onMouseEnter={() => setHovered(true)}
			onMouseLeave={() => setHovered(false)}
			onFocus={() => setHovered(true)}
			onBlur={() => setHovered(false)}
			style={{
				background: hovered ? 'var(--background-modifier-selected)' : 'var(--markup-mention-fill)',
				color: 'var(--text-link)',
				borderRadius: 3,
				padding: '0 2px',
				fontWeight: 500,
				border: 'none',
				cursor: 'pointer',
				font: 'inherit',
				textDecoration: hovered ? 'underline' : 'none',
				transition: 'background 80ms ease',
			}}
			data-flx="discord.mode.chat.channel-link"
		>
			{children}
		</button>
	);
};

function renderInline(
	nodes: Array<DiscordInlineNode>,
	keyPrefix: string,
	onChannelLink?: ChannelLinkHandler,
): Array<React.ReactNode> {
	return nodes.map((node, i) => {
		const key = `${keyPrefix}-${i}`;
		switch (node.type) {
			case 'text':
				return <span key={key}>{node.text}</span>;
			case 'code':
				return (
					<code key={key} style={{background: 'var(--code-inline-bg)', color: 'var(--code-text)', borderRadius: 4, padding: '1px 4px', fontSize: '0.9em'}}>
						{node.text}
					</code>
				);
			case 'mention':
				// <#id> is a navigation target (build32 NG: 踏めない).
				// Display name only; the id rides along for the click.
				if (node.kind === 'channel' && node.id && onChannelLink) {
					const channelId = node.id;
					return (
						<HoverMentionButton
							key={key}
							title={`${node.label} チャンネルを開く`}
							onClick={() => onChannelLink(channelId, null)}
						>
							{node.label}
						</HoverMentionButton>
					);
				}
				return (
					<span key={key} style={{background: 'var(--markup-mention-fill)', color: 'var(--text-link)', borderRadius: 3, padding: '0 2px', fontWeight: 500}} data-flx="discord.mode.chat.mention">
						{node.label}
					</span>
				);
			case 'emoji':
				return (
					<img
						key={key}
						src={`https://cdn.discordapp.com/emojis/${node.id}.${node.animated ? 'gif' : 'png'}?size=48`}
						alt={`:${node.name}:`}
						title={`:${node.name}:`}
						style={{height: 22, verticalAlign: 'middle'}}
						data-flx="discord.mode.chat.emoji"
					/>
				);
			case 'timestamp':
				return (
					<span
						key={key}
						title={formatDiscordTimestamp(node.unix, 'F')}
						style={{background: 'var(--background-modifier-hover)', borderRadius: 3, padding: '0 2px'}}
						data-flx="discord.mode.chat.timestamp"
					>
						{formatDiscordTimestamp(node.unix, node.style)}
					</span>
				);
			case 'link': {
				// discord.com/channels/... is internal navigation, not an
				// external page (build32 NG: 別チャンネルリンクが踏めない).
				const channelLink = parseDiscordChannelLink(node.url);
				if (channelLink && onChannelLink) {
					return (
						<HoverAnchor
							key={key}
							href={node.url}
							title={`チャンネルを開く: ${node.url}`}
							onClick={(e) => {
								e.preventDefault();
								onChannelLink(channelLink.channelId, channelLink.guildId);
							}}
							dataFlx="discord.mode.chat.channel-url-link"
						>
							{node.children ? renderInline(node.children, key, onChannelLink) : node.label}
						</HoverAnchor>
					);
				}
				return (
					<HoverAnchor
						key={key}
						href={node.url}
						title={node.url}
						target="_blank"
						dataFlx="discord.mode.chat.external-link"
					>
						{node.children ? renderInline(node.children, key, onChannelLink) : node.label}
					</HoverAnchor>
				);
			}
			case 'bold':
				return <strong key={key}>{renderInline(node.children, key, onChannelLink)}</strong>;
			case 'italic':
				return <em key={key}>{renderInline(node.children, key, onChannelLink)}</em>;
			case 'underline':
				return <u key={key}>{renderInline(node.children, key, onChannelLink)}</u>;
			case 'strike':
				return <s key={key}>{renderInline(node.children, key, onChannelLink)}</s>;
			case 'spoiler':
				return <SpoilerSpan key={key}>{renderInline(node.children, key, onChannelLink)}</SpoilerSpan>;
			default:
				return null;
		}
	});
}

function renderBlocks(
	blocks: Array<DiscordBlock>,
	keyPrefix: string,
	onChannelLink?: ChannelLinkHandler,
): Array<React.ReactNode> {
	return blocks.map((block, i) => {
		const key = `${keyPrefix}-b${i}`;
		switch (block.type) {
			case 'codeBlock':
				return (
					<pre key={key} style={{background: 'var(--code-block-bg)', color: 'var(--code-text)', border: '1px solid var(--code-block-border)', borderRadius: 6, padding: '8px 12px', overflowX: 'auto', margin: '4px 0', fontSize: 13}} data-flx="discord.mode.chat.code-block">
						<code>{block.text}</code>
					</pre>
				);
			case 'heading':
				return (
					<div key={key} style={{fontWeight: 800, fontSize: block.level === 1 ? 20 : block.level === 2 ? 17 : 15, margin: '6px 0 2px'}}>
						{renderInline(block.children, key, onChannelLink)}
					</div>
				);
			case 'quote':
				return (
					<div key={key} style={{borderLeft: '4px solid var(--interactive-muted)', borderRadius: 4, paddingLeft: 12, margin: '2px 0', color: 'var(--text-chat-muted)', whiteSpace: 'pre-wrap'}}>
						{renderInline(block.children, key, onChannelLink)}
					</div>
				);
			case 'listItem':
				return (
					<div key={key} style={{paddingLeft: 20 + block.depth * 16, textIndent: -14}}>
						• {renderInline(block.children, key, onChannelLink)}
					</div>
				);
			case 'orderedListItem':
				return (
					<div key={key} style={{paddingLeft: 24 + block.depth * 16, textIndent: -18}}>
						{block.index}. {renderInline(block.children, key, onChannelLink)}
					</div>
				);
			case 'subtext':
				return (
					<div key={key} style={{fontSize: 12, color: 'var(--text-chat-muted)', lineHeight: 1.4}}>
						{renderInline(block.children, key, onChannelLink)}
					</div>
				);
			default:
				return (
					<div key={key} style={{minHeight: '1em', overflowWrap: 'anywhere'}}>
						{renderInline(block.children, key, onChannelLink)}
					</div>
				);
		}
	});
}

const formatTimestamp = (iso?: string): string => {
	if (!iso) return '';
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return '';
	return new Intl.DateTimeFormat('ja-JP', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'}).format(date);
};

const systemMessageText = (m: Message): string | null => {
	const name = userDisplayName(m.author);
	switch (m.type) {
		case 7: return `👋 ${name} がサーバーに参加しました。ようこそ！`;
		case 1: return `📌 ${name} がメッセージをピン留めしました`;
		case 2: return `📞 ${name} が通話を開始しました`;
		case 3: return `📞 通話が終了しました`;
		case 4: return `✏️ チャンネル名が変更されました`;
		case 5: return `🖼 チャンネルアイコンが変更されました`;
		case 6: return `📌 ${name} がメッセージをピン留めしました`;
		case 8: return `🚀 ${name} がサーバーをブーストしました`;
		case 9: case 10: case 11: return `🚀 ${name} のブーストでサーバーがレベルアップしました`;
		case 12: return `📣 ${name} がチャンネルをフォローしました`;
		case 18: return `🧵 ${name} がスレッドを作成しました${m.thread ? `: ${m.thread.name}` : ''}`;
		case 21: return `🧵 スレッドへの招待`;
		case 22: return `💡 リマインダー`;
		case 24: return `🤖 ${name} のコマンド実行結果`;
		default: return null;
	}
};
const renderComponents = (components: Array<MessageComponent> | undefined, keyPrefix: string): React.ReactNode => {
	if (!components?.length) return null;
	return (<div style={{display:'flex',flexDirection:'column',gap:6,marginTop:6}} data-flx="discord.mode.chat.components">{components.map((c,i)=>{
		const key=`${keyPrefix}-${i}`;
		if (c.type===1) return <div key={key} style={{display:'flex',gap:6,flexWrap:'wrap'}}>{renderComponents(c.components,key)}</div>;
		if (c.type===2) { const inner=<>{c.emoji?.name ? `${c.emoji.name} ` : ''}{c.label ?? 'ボタン'}{c.url ? ' ↗' : ''}</>; const style: React.CSSProperties={padding:'6px 12px',borderRadius:6,border:'none',background:c.style===4?'var(--status-danger)':c.style===3?'var(--status-online, #23a55a)':c.style===1?'var(--brand-primary)':'var(--background-secondary-lighter)',color:'#fff',cursor:c.disabled?'default':'pointer',opacity:c.disabled?0.5:1,fontWeight:600,textDecoration:'none'}; return c.url ? <a key={key} href={c.url} target="_blank" rel="noreferrer" style={style} data-flx="discord.mode.chat.component-button">{inner}</a> : <button key={key} type="button" disabled title="このボタンはBot操作のためここでは実行できません" style={style} data-flx="discord.mode.chat.component-button">{inner}</button>; }
		if (c.type===3||c.type===5||c.type===6||c.type===7||c.type===8) return <select key={key} disabled aria-label="セレクトメニュー（表示のみ）" style={{maxWidth:360,padding:'6px 8px',borderRadius:6}} data-flx="discord.mode.chat.component-select"><option>{c.options?.[0]?.label ?? '選択肢'}</option>{(c.options??[]).slice(1).map((o,j)=><option key={j}>{o.label}</option>)}</select>;
		if (c.type===10) return <div key={key} data-flx="discord.mode.chat.component-text">{c.content}</div>;
		if (c.components?.length) return <div key={key} style={{border:'1px solid var(--background-modifier-accent)',borderRadius:8,padding:10}}>{renderComponents(c.components,key)}</div>;
		return <div key={key} style={{color:'var(--text-chat-muted)',fontSize:12}} data-flx="discord.mode.chat.component-unknown">未対応のコンポーネント（type {c.type}）</div>;
	})}</div>);
};
const EmbedView: React.FC<{embed: Embed; lookup: DiscordMentionLookup; onChannelLink?: ChannelLinkHandler}> = ({embed, lookup, onChannelLink}) => {
	const color = embed.color ? `#${embed.color.toString(16).padStart(6, '0')}` : 'var(--background-modifier-accent)';
	return (
		<div
			style={{borderLeft: `4px solid ${color}`, background: 'var(--background-secondary-alt)', borderRadius: 6, padding: '10px 14px', marginTop: 6, maxWidth: 520}}
			data-flx="discord.mode.chat.embed"
		>
			{embed.author?.name && (
				<div style={{display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 700}}>
					{embed.author.icon_url && <img src={embed.author.icon_url} alt="" style={{width: 20, height: 20, borderRadius: '50%'}} />}
					{embed.author.name}
				</div>
			)}
			{embed.title &&
				(embed.url ? (
					<HoverAnchor href={embed.url} title={embed.url} target="_blank" style={{fontWeight: 700, display: 'block', marginTop: 4}} dataFlx="discord.mode.chat.embed-link">
						{embed.title}
					</HoverAnchor>
				) : (
					<div style={{fontWeight: 700, marginTop: 4}}>{embed.title}</div>
				))}
			{embed.description && <div style={{marginTop: 4, fontSize: 14}}>{renderBlocks(parseDiscordMarkdown(embed.description, lookup), 'embed-desc', onChannelLink)}</div>}
			{embed.fields && embed.fields.length > 0 && (
				<div style={{display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 8}}>
					{embed.fields.map((field, i) => (
						<div key={i} style={{flex: field.inline ? '1 1 140px' : '1 1 100%', minWidth: 0}}>
							<div style={{fontSize: 13, fontWeight: 700}}>{field.name}</div>
							<div style={{fontSize: 14}}>{renderBlocks(parseDiscordMarkdown(field.value, lookup), `embed-field-${i}`, onChannelLink)}</div>
						</div>
					))}
				</div>
			)}
			{embed.provider?.name && <div style={{fontSize: 12, color: 'var(--text-chat-muted)'}}>{embed.provider.name}</div>}
			{embed.video?.url && <video src={embed.video.url} controls style={{maxWidth: 400, width: '100%', borderRadius: 6, marginTop: 8}} data-flx="discord.mode.chat.embed-video" />}
			{embed.thumbnail?.url && <img src={embed.thumbnail.url} alt="" style={{maxWidth: 120, borderRadius: 6, marginTop: 8}} />}
			{embed.image?.url && <img src={embed.image.url} alt="" style={{maxWidth: 400, width: '100%', borderRadius: 6, marginTop: 8}} />}
			{(embed.footer?.text || embed.timestamp) && (
				<div style={{fontSize: 12, color: 'var(--text-chat-muted)', marginTop: 8}}>
					{embed.footer?.text}
					{embed.footer?.text && embed.timestamp ? ' • ' : ''}
					{formatTimestamp(embed.timestamp)}
				</div>
			)}
		</div>
	);
};


// --- Discord-like forum view ---
// Header/topic, search, tag filter chips, sort (recent activity /
// creation / replies), list/gallery toggle and post cards with owner,
// created/archive time, reply/member counts, tag chips and archived
// badge. All data comes from the thread objects already fetched
// (active + archived); owner names resolve from the loaded member list
// only, never raw IDs.
type ForumSort = 'activity' | 'created' | 'replies';
type ForumLayout = 'list' | 'gallery';

const snowflakeTime = (id?: string | null): number => {
	if (!id) return 0;
	try {
		return Number(BigInt(id) >> 22n) + 1420070400000;
	} catch {
		return 0;
	}
};
const threadCreatedAt = (t: Channel): number => {
	const created = t.thread_metadata?.create_timestamp
		? new Date(t.thread_metadata.create_timestamp).getTime()
		: Number.NaN;
	return Number.isNaN(created) ? snowflakeTime(t.id) : created;
};
const threadActivityAt = (t: Channel): number =>
	snowflakeTime(t.last_message_id) ||
	(t.thread_metadata?.archive_timestamp
		? new Date(t.thread_metadata.archive_timestamp).getTime() || 0
		: 0) ||
	threadCreatedAt(t);
const threadReplyCount = (t: Channel): number | null => {
	const total = t.total_message_sent ?? t.message_count;
	return total == null ? null : Math.max(0, total - 1);
};
const formatForumDateTime = (ms: number): string =>
	ms > 0
		? new Intl.DateTimeFormat('ja-JP', {
				year: 'numeric',
				month: 'numeric',
				day: 'numeric',
				hour: '2-digit',
				minute: '2-digit',
			}).format(new Date(ms))
		: '';

const ForumView: React.FC<{
	forumName: string;
	topic?: string | null;
	availableTags: Array<ForumTag>;
	defaultSortOrder?: number | null;
	defaultForumLayout?: number;
	threads: Array<Channel>;
	members: Array<Member>;
	onOpen: (thread: Channel) => void;
}> = ({forumName, topic, availableTags, defaultSortOrder, defaultForumLayout, threads, members, onOpen}) => {
	// Discord defaults: sort 0=recent activity, 1=creation date;
	// layout 1=list, 2=gallery.
	const [query, setQuery] = useState('');
	const [selectedTagIds, setSelectedTagIds] = useState<Array<string>>([]);
	const [sort, setSort] = useState<ForumSort>(defaultSortOrder === 1 ? 'created' : 'activity');
	const [layout, setLayout] = useState<ForumLayout>(defaultForumLayout === 2 ? 'gallery' : 'list');
	const [hoverId, setHoverId] = useState<string | null>(null);

	const ownerById = useMemo(() => new Map(members.map((m) => [m.user.id, m])), [members]);
	const tagById = useMemo(() => new Map(availableTags.map((tag) => [tag.id, tag])), [availableTags]);
	const tagCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const t of threads) {
			for (const id of t.applied_tags ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
		}
		return counts;
	}, [threads]);
	const archivedCount = threads.filter((t) => t.thread_metadata?.archived).length;

	const visibleThreads = useMemo(() => {
		const needle = query.trim().toLowerCase();
		const filtered = threads.filter((t) => {
			if (selectedTagIds.length > 0 && !selectedTagIds.every((id) => (t.applied_tags ?? []).includes(id))) {
				return false;
			}
			if (!needle) return true;
			const owner = t.owner_id ? ownerById.get(t.owner_id) : undefined;
			const haystack = [
				t.name,
				owner ? displayNameOf(owner) : '',
				...(t.applied_tags ?? []).map((id) => tagById.get(id)?.name ?? ''),
			]
				.join('\n')
				.toLowerCase();
			return haystack.includes(needle);
		});
		const by = {
			activity: (a: Channel, b: Channel) => threadActivityAt(b) - threadActivityAt(a),
			created: (a: Channel, b: Channel) => threadCreatedAt(b) - threadCreatedAt(a),
			replies: (a: Channel, b: Channel) =>
				(threadReplyCount(b) ?? -1) - (threadReplyCount(a) ?? -1) ||
				threadActivityAt(b) - threadActivityAt(a),
		}[sort];
		return [...filtered].sort(by);
	}, [threads, query, selectedTagIds, sort, ownerById, tagById]);

	const toggleTag = (id: string) =>
		setSelectedTagIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
	const clearFilters = () => {
		setQuery('');
		setSelectedTagIds([]);
	};
	const isFiltered = query.trim() !== '' || selectedTagIds.length > 0;
	const chipStyle = (selected: boolean): React.CSSProperties => ({
		display: 'inline-flex',
		alignItems: 'center',
		gap: 4,
		padding: '4px 10px',
		borderRadius: 999,
		border: '1px solid var(--background-modifier-accent)',
		background: selected ? 'var(--brand-primary)' : 'var(--background-secondary-lighter)',
		color: selected ? 'var(--text-on-brand-primary)' : 'inherit',
		cursor: 'pointer',
		fontSize: 12,
		fontWeight: 600,
	});
	const toggleStyle = (selected: boolean): React.CSSProperties => ({
		padding: '6px 10px',
		borderRadius: 6,
		border: '1px solid var(--background-modifier-accent)',
		background: selected ? 'var(--background-modifier-selected)' : 'transparent',
		color: 'inherit',
		cursor: 'pointer',
		fontSize: 13,
		fontWeight: selected ? 700 : 400,
	});

	return (
		<div
			style={{flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12}}
			data-flx="discord.mode.threads"
		>
			<div data-flx="discord.mode.threads.header">
				<div style={{display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap'}}>
					<strong style={{fontSize: 20}}>💬 {forumName}</strong>
					<span style={{fontSize: 12, color: 'var(--text-chat-muted)'}}>
						{isFiltered ? `${visibleThreads.length} / ${threads.length}件` : `${threads.length}件`}
						{archivedCount > 0 ? `（アーカイブ済み ${archivedCount}件）` : ''}
					</span>
				</div>
				{topic && (
					<div
						style={{marginTop: 4, fontSize: 13, color: 'var(--text-chat-muted)', overflowWrap: 'anywhere'}}
						data-flx="discord.mode.threads.topic"
					>
						{topic}
					</div>
				)}
			</div>
			<div style={{display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center'}} data-flx="discord.mode.threads.controls">
				<input
					type="search"
					aria-label="フォーラム内を検索"
					placeholder="投稿を検索"
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					style={{
						flex: '1 1 200px',
						minHeight: 36,
						padding: '6px 10px',
						borderRadius: 8,
						border: '1px solid var(--background-modifier-accent)',
						background: 'var(--background-textarea)',
						color: 'inherit',
					}}
					data-flx="discord.mode.threads.search"
				/>
				<select
					aria-label="並び替え"
					value={sort}
					onChange={(e) => setSort(e.target.value as ForumSort)}
					style={{
						minHeight: 36,
						padding: '6px 8px',
						borderRadius: 8,
						border: '1px solid var(--background-modifier-accent)',
						background: 'var(--background-textarea)',
						color: 'inherit',
					}}
					data-flx="discord.mode.threads.sort"
				>
					<option value="activity">最近のアクティビティ</option>
					<option value="created">作成日時</option>
					<option value="replies">返信数</option>
				</select>
				<span style={{display: 'inline-flex', gap: 4}} role="group" aria-label="表示形式">
					<button
						type="button"
						aria-pressed={layout === 'list'}
						onClick={() => setLayout('list')}
						style={toggleStyle(layout === 'list')}
						data-flx="discord.mode.threads.layout-list"
					>
						☰ リスト
					</button>
					<button
						type="button"
						aria-pressed={layout === 'gallery'}
						onClick={() => setLayout('gallery')}
						style={toggleStyle(layout === 'gallery')}
						data-flx="discord.mode.threads.layout-gallery"
					>
						▦ ギャラリー
					</button>
				</span>
			</div>
			{availableTags.length > 0 && (
				<div
					style={{display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center'}}
					data-flx="discord.mode.threads.tag-filters"
				>
					<button
						type="button"
						aria-pressed={selectedTagIds.length === 0}
						onClick={() => setSelectedTagIds([])}
						style={chipStyle(selectedTagIds.length === 0)}
						data-flx="discord.mode.threads.tag-filter-all"
					>
						すべて
					</button>
					{availableTags.map((tag) => (
						<button
							key={tag.id}
							type="button"
							aria-pressed={selectedTagIds.includes(tag.id)}
							onClick={() => toggleTag(tag.id)}
							style={chipStyle(selectedTagIds.includes(tag.id))}
							data-flx="discord.mode.threads.tag-filter"
						>
							{tag.emoji_name ? `${tag.emoji_name} ` : ''}
							{tag.name}
							<span style={{opacity: 0.75}}>{tagCounts.get(tag.id) ?? 0}</span>
						</button>
					))}
				</div>
			)}
			{visibleThreads.length === 0 ? (
				<div
					style={{
						padding: '32px 16px',
						textAlign: 'center',
						color: 'var(--text-chat-muted)',
						border: '1px dashed var(--background-modifier-accent)',
						borderRadius: 12,
					}}
					data-flx="discord.mode.threads.empty"
				>
					<div style={{fontSize: 28}} aria-hidden="true">
						💬
					</div>
					<div style={{marginTop: 8, fontWeight: 700, color: 'inherit'}}>
						{threads.length === 0 ? 'まだ投稿がありません' : '条件に合う投稿がありません'}
					</div>
					<div style={{marginTop: 4, fontSize: 13}}>
						{threads.length === 0
							? 'このフォーラムにはアクティブ・アーカイブ済みともスレッドがありません'
							: '検索語やタグの絞り込みを変えてみてください'}
					</div>
					{isFiltered && (
						<button
							type="button"
							onClick={clearFilters}
							style={{...toggleStyle(false), marginTop: 12}}
							data-flx="discord.mode.threads.clear-filters"
						>
							絞り込みを解除
						</button>
					)}
				</div>
			) : (
				<div
					style={
						layout === 'gallery'
							? {display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12}
							: {display: 'flex', flexDirection: 'column', gap: 8}
					}
					data-flx="discord.mode.threads.list"
				>
					{visibleThreads.map((t) => {
						const owner = t.owner_id ? ownerById.get(t.owner_id) : undefined;
						const archived = t.thread_metadata?.archived === true;
						const pinned = ((t.flags ?? 0) & 2) !== 0;
						const replies = threadReplyCount(t);
						const hovered = hoverId === t.id;
						return (
							<button
								key={t.id}
								type="button"
								onClick={() => onOpen(t)}
								onMouseEnter={() => setHoverId(t.id)}
								onMouseLeave={() => setHoverId((prev) => (prev === t.id ? null : prev))}
								onFocus={() => setHoverId(t.id)}
								onBlur={() => setHoverId((prev) => (prev === t.id ? null : prev))}
								style={{
									display: 'flex',
									flexDirection: 'column',
									gap: 8,
									textAlign: 'left',
									padding: '14px 16px',
									minHeight: layout === 'gallery' ? 150 : undefined,
									borderRadius: 12,
									border: `1px solid ${hovered ? 'var(--brand-primary)' : 'var(--background-modifier-accent)'}`,
									background: hovered
										? 'var(--background-modifier-hover)'
										: 'var(--background-secondary-lighter)',
									boxShadow: hovered ? '0 2px 8px rgba(0,0,0,0.25)' : 'none',
									color: 'inherit',
									cursor: 'pointer',
									transition: 'background 80ms ease, border-color 80ms ease',
								}}
								data-flx="discord.mode.threads.thread"
							>
								<span style={{display: 'flex', alignItems: 'center', gap: 8, width: '100%'}}>
									{owner ? (
										<img
											src={avatarUrlOf(owner.user)}
											alt=""
											style={{width: 24, height: 24, borderRadius: '50%', flex: 'none'}}
										/>
									) : (
										<span
											aria-hidden="true"
											style={{
												width: 24,
												height: 24,
												borderRadius: '50%',
												flex: 'none',
												display: 'inline-flex',
												alignItems: 'center',
												justifyContent: 'center',
												background: 'var(--background-modifier-selected)',
												fontSize: 12,
											}}
										>
											?
										</span>
									)}
									<span style={{fontSize: 13, fontWeight: 600}} data-flx="discord.mode.threads.thread.owner">
										{owner ? displayNameOf(owner) : '投稿者不明'}
									</span>
									<span style={{marginLeft: 'auto', display: 'inline-flex', gap: 4, flex: 'none'}}>
										{pinned && (
											<span
												style={{
													fontSize: 11,
													fontWeight: 700,
													padding: '2px 6px',
													borderRadius: 4,
													background: 'var(--background-modifier-selected)',
												}}
												data-flx="discord.mode.threads.thread.pinned-badge"
											>
												📌 固定
											</span>
										)}
										{archived && (
											<span
												style={{
													fontSize: 11,
													fontWeight: 700,
													padding: '2px 6px',
													borderRadius: 4,
													background: 'var(--background-modifier-selected)',
													color: 'var(--text-chat-muted)',
												}}
												data-flx="discord.mode.threads.thread.archived-badge"
											>
												📦 アーカイブ済み
											</span>
										)}
									</span>
								</span>
								<span
									style={{
										display: 'block',
										fontWeight: 700,
										fontSize: 16,
										overflowWrap: 'anywhere',
										flex: layout === 'gallery' ? 1 : undefined,
									}}
								>
									{t.name}
								</span>
								{(t.applied_tags?.length ?? 0) > 0 && (
									<span style={{display: 'flex', gap: 4, flexWrap: 'wrap'}} data-flx="discord.mode.threads.thread.tags">
										{(t.applied_tags ?? []).map((id) => {
											const tag = tagById.get(id);
											return (
												<span
													key={id}
													style={{
														fontSize: 11,
														fontWeight: 600,
														padding: '2px 8px',
														borderRadius: 999,
														background: 'var(--background-modifier-selected)',
													}}
												>
													{tag?.emoji_name ? `${tag.emoji_name} ` : ''}
													{tag?.name ?? 'タグ'}
												</span>
											);
										})}
									</span>
								)}
								<span
									style={{
										display: 'flex',
										gap: 12,
										flexWrap: 'wrap',
										fontSize: 12,
										color: 'var(--text-chat-muted)',
									}}
									data-flx="discord.mode.threads.thread.meta"
								>
									<span title={`作成: ${formatForumDateTime(threadCreatedAt(t))}`}>
										🕒 {formatForumDateTime(threadCreatedAt(t))}
									</span>
									{archived && t.thread_metadata?.archive_timestamp && (
										<span title={`アーカイブ: ${formatForumDateTime(new Date(t.thread_metadata.archive_timestamp).getTime())}`}>
											📦 {formatForumDateTime(new Date(t.thread_metadata.archive_timestamp).getTime())}
										</span>
									)}
									{replies != null && <span>💬 返信 {replies}件</span>}
									{t.member_count != null && <span>👥 参加 {t.member_count}人</span>}
								</span>
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
};

export const DiscordMode: React.FC<{onClose: () => void; onOpenSettings: () => void; onOpenMixer?: () => void}> = observer(
	({onClose, onOpenSettings, onOpenMixer}) => {
		useMediaEngineVersion();
		const [token, setTokenState] = useState(loadSavedToken);
		// Latest token outside render closures: connect/api must never
		// send the empty/stale state captured on a previous open.
		const tokenRef = useRef(token);
		const tokenSaveFailedRef = useRef(false);
		const [sidebarWidth, setSidebarWidth] = useState(() => loadDiscordSettings().sidebarWidth);
		// Mixer split (io追加): StudioMixerOverlay shrinks the Fluxer
		// app container, but this screen is a body portal fixed to
		// bottom:0, so the mixer covered it as an overlay. Track the
		// mixer element height and inset this screen's bottom edge by
		// the same amount: one shared split boundary that follows the
		// ratio drag, the saved ratio and close, exactly as Fluxer.
		const [mixerHeight, setMixerHeight] = useState(0);
		// Auth failure (401/未入力) reopens the token entry even while
		// guilds are on screen; cleared by a successful connect.
		const [tokenAuthFailed, setTokenAuthFailed] = useState(false);
		useEffect(() => {
			let observer: ResizeObserver | null = null;
			const attach = () => {
				const mixer = document.querySelector('[data-flx="voice.studio2.mixer-overlay"]');
				if (!mixer) {
					setMixerHeight(0);
					return;
				}
				setMixerHeight(mixer.getBoundingClientRect().height);
				observer?.disconnect();
				observer = new ResizeObserver(() => {
					setMixerHeight(mixer.getBoundingClientRect().height);
				});
				observer.observe(mixer);
			};
			attach();
			const mutations = new MutationObserver(attach);
			mutations.observe(document.body, {childList: true});
			return () => {
				observer?.disconnect();
				mutations.disconnect();
			};
		}, []);
		const sidebarWidthRef = useRef(sidebarWidth);
		sidebarWidthRef.current = sidebarWidth;
		const [guilds, setGuilds] = useState(() => discordSession.guilds);
		const [guildId, setGuildId] = useState(() => discordSession.guildId);
		const [channels, setChannels] = useState(() => discordSession.channels);
		const [channelId, setChannelId] = useState(() => discordSession.channelId);
		const [members, setMembers] = useState(() => discordSession.members);
		const [roles, setRoles] = useState(() => discordSession.roles);
		const [messages, setMessages] = useState(() => discordSession.messages);
		const [draft, setDraft] = useState('');
		const [dmName, setDmName] = useState(() => discordSession.dmName);
		const [view, setView] = useState<DiscordView>(() => discordSession.view);
		const [selfUser, setSelfUser] = useState<DiscordUser | null>(() => discordSession.selfUser);
		const [collapsedCategories, setCollapsedCategories] = useState<ReadonlySet<string>>(new Set());
		const [memo, setMemo] = useState(loadPersonalMemo);
		const memoRef = useRef(memo);
		memoRef.current = memo;
		const [memoSaved, setMemoSaved] = useState(true);
		const [status, setStatus] = useState(() => discordSession.status);
		const [voiceState, setVoiceState] = useState<DiscordVoiceState>(() => getDiscordVoiceState());
		useEffect(() => subscribeDiscordVoice(setVoiceState), []);
		// Per-user receive volume (percent by Discord user id); the gain
		// itself lives in discordVoice.ts, this only mirrors it for sliders.
		const [userVolumes, setUserVolumes] = useState<Record<string, number>>(() => getDiscordUserVolumes());
		useEffect(() => subscribeDiscordUserVolumes(setUserVolumes), []);
		const [homeSelected, setHomeSelected] = useState(() => discordSession.homeSelected);
		const [dmUsers, setDmUsers] = useState(() => discordSession.dmUsers);
		const [dmConversations, setDmConversations] = useState(() => discordSession.dmConversations);
		const [menu, setMenu] = useState<{x: number; y: number; items: Array<{label: string; run: () => void}>} | null>(null);
		// Fluxer準拠チャット機能: inline edit / reply target / hover bar /
		// emoji picker. Editing and replying are per-open-chat UI state.
		const [editingId, setEditingId] = useState<string | null>(null);
		const [editDraft, setEditDraft] = useState('');
		const [replyTo, setReplyTo] = useState<Message | null>(null);
		const [hoverId, setHoverId] = useState<string | null>(null);
		const [emojiPickerFor, setEmojiPickerFor] = useState<string | null>(null);
		const [profile, setProfile] = useState<{user: DiscordUser; member?: Member} | null>(null);
		// Monotonic request sequence: a slow earlier response must never
		// overwrite the channel/DM/guild the user has since opened.
		const requestSeqRef = useRef(0);
		const nextSeq = () => ++requestSeqRef.current;
		const isCurrentSeq = (seq: number) => seq === requestSeqRef.current;
		const messagesScrollRef = useRef<HTMLDivElement | null>(null);
		const memoSaveTimerRef = useRef<number | null>(null);

		// Write-through: closing the mode unmounts this component, so the
		// session store must always hold the latest logged-in screen.
		useEffect(() => {
			discordSession.guilds = guilds;
			discordSession.guildId = guildId;
			discordSession.channels = channels;
			discordSession.channelId = channelId;
			discordSession.members = members;
			discordSession.roles = roles;
			discordSession.messages = messages;
			discordSession.dmName = dmName;
			discordSession.view = view;
			discordSession.status = status;
			discordSession.homeSelected = homeSelected;
			discordSession.dmUsers = dmUsers;
			discordSession.dmConversations = dmConversations;
		}, [guilds, guildId, channels, channelId, members, roles, messages, dmName, view, status, homeSelected, dmUsers, dmConversations]);

		const setToken = (v: string) => {
			setTokenState(v);
			tokenRef.current = v;
			if (normalizeDiscordToken(v)) {
				tokenSaveFailedRef.current = !saveToken(v);
				if (tokenSaveFailedRef.current) {
					setStatus('トークンの保存に失敗しました（プロファイルへ書き込めません）。接続はできますが次回保持されません');
				}
			}
		};
		// Single token source for every API call: the normalized current
		// value, falling back to the saved token when state is empty
		// (reopen before settings reflection, cleared field, ...).
		const currentToken = useCallback((): string => {
			return normalizeDiscordToken(tokenRef.current) || loadSavedToken();
		}, []);

		useEffect(() => {
			const key = (e: KeyboardEvent) => {
				// Settings opened from Discord mode sits above it (modal z-index);
				// Esc there closes settings only, never the mode underneath.
				if (e.key === 'Escape' && !Modal.hasModalOfModalType('user-settings') && !Modal.hasModalOpen()) onClose();
			};
			window.addEventListener('keydown', key);
			return () => window.removeEventListener('keydown', key);
		}, [onClose]);

		// Personal memo flush: closing the mode unmounts this component;
		// the debounced save must not lose the last keystrokes.
		const flushMemo = useCallback(() => {
			if (memoSaveTimerRef.current !== null) {
				window.clearTimeout(memoSaveTimerRef.current);
				memoSaveTimerRef.current = null;
			}
			updateStudioProfile((profile) => {
				profile.personalMemo = memoRef.current;
			});
		}, []);
		useEffect(() => {
			installDebugActionRecorder();
			return () => {
				flushMemo();
			};
		}, [flushMemo]);
		// Settings reflection: token saved/deleted in Discord settings
		// (or another tab) applies here immediately; deletion returns
		// this surface to 未ログイン without reopening.
		useEffect(
			() =>
				subscribeStudioSettings((detail) => {
					const next = loadSavedToken();
					// An unrelated settings change (sidebar width, profile
					// write from another surface) whose saved token reads
					// empty — e.g. the token save failed on quota — must
					// never wipe the token already typed/connected here:
					// that left the surface logged in while every API call
					// read 未入力 (build32 NG). Only an explicit deletion
					// clears it.
					if (!next && normalizeDiscordToken(tokenRef.current) && !detail?.discordTokenDeleted) {
						setSidebarWidth(loadDiscordSettings().sidebarWidth);
						return;
					}
					tokenRef.current = next;
					setSidebarWidth(loadDiscordSettings().sidebarWidth);
					setTokenState((prev) => (normalizeDiscordToken(prev) === next ? prev : next));
					if (!next && discordSession.connected) {
						discordSession.connected = false;
						discordSession.selfUser = null;
						setSelfUser(null);
						setGuilds([]);
						setChannels([]);
						setMembers([]);
						setStatus('未ログイン（トークンが削除されました）');
					}
				}),
			[],
		);

		const api = useCallback(
			(path: string, init?: {method?: string; body?: string}) => discordApi(currentToken(), path, init),
			[currentToken],
		);

		const scrollMessagesToBottom = () => {
			window.requestAnimationFrame(() => {
				const el = messagesScrollRef.current;
				if (el) el.scrollTop = el.scrollHeight;
			});
		};

		const fetchMessages = useCallback(
			async (targetChannelId: string, seq: number) => {
				const list = (await api(`/channels/${targetChannelId}/messages?limit=50`)) as Array<Message>;
				if (!isCurrentSeq(seq)) return;
				setMessages(list);
				scrollMessagesToBottom();
			},
			[api],
		);

		const loadGuild = useCallback(
			async (id: string) => {
				const seq = nextSeq();
				setGuildId(id);
				setHomeSelected(false);
				setView({kind: 'chat'});
				setDmName(null);
				setMessages([]);
				let ch: Array<Channel>;
				try {
					const raw = ((await api(`/guilds/${id}/channels`)) as Array<Channel>).filter((c) =>
						LISTED_CHANNEL_TYPES.has(c.type),
					);
					// Fluxer準拠の表示順: Fluxer本体の順序関数そのまま
					// (カテゴリ配下に集約、テキスト系→ボイス系、各position順)。
					ch = sortChannelsForOrdering(raw.map((c) => ({...c, parentId: c.parent_id ?? null})));
				// Active threads are not in /guilds/{id}/channels; merge
				// under parents so they are visible in the list.
				try {
					const active = (await api(`/guilds/${id}/threads/active`)) as {threads?: Array<Channel>};
					const threads = (active.threads ?? []).filter((t) => isThreadType(t.type));
					if (threads.length) {
						const byParent = new Map<string, Array<Channel>>();
						for (const t of threads) { const k=t.parent_id??''; byParent.set(k,[...(byParent.get(k)??[]),t]); }
						const merged: Array<Channel> = [];
						for (const c of ch) { merged.push(c); merged.push(...(byParent.get(c.id) ?? [])); }
						ch = merged;
					}
				} catch { /* threads optional */ }
				} catch (e) {
					if (isCurrentSeq(seq)) {
						setStatus(`チャンネル取得失敗: ${e instanceof Error ? e.message : String(e)}`);
					}
					return;
				}
				if (!isCurrentSeq(seq)) return;
				setChannels(ch);
				const firstText = ch.find((c) => c.type === CHANNEL_TYPE.TEXT || c.type === CHANNEL_TYPE.ANNOUNCEMENT);
				setChannelId(firstText?.id ?? null);
				try {
					const [list, roleList] = await Promise.all([
						api(`/guilds/${id}/members?limit=1000`) as Promise<Array<Member>>,
						api(`/guilds/${id}/roles`) as Promise<Array<Role>>,
					]);
					if (isCurrentSeq(seq)) {
						setMembers(list);
						setRoles(roleList);
					}
				} catch {
					if (isCurrentSeq(seq)) {
						setMembers([]);
						setRoles([]);
					}
				}
				if (firstText) {
					try {
						await fetchMessages(firstText.id, seq);
					} catch (e) {
						if (isCurrentSeq(seq)) {
							setStatus(`履歴取得失敗: ${e instanceof Error ? e.message : String(e)}`);
						}
					}
				}
			},
			[api, fetchMessages],
		);

		const connect = useCallback(async () => {
			const seq = nextSeq();
			// Re-read the saved token at connect time: reopening used to
			// send the empty/stale component state and get 401 even
			// though a valid token was saved. The saved profile is the
			// single source of truth unless its last save failed.
			const savedToken = loadSavedToken();
			const effectiveToken =
				!tokenSaveFailedRef.current && savedToken ? savedToken : normalizeDiscordToken(tokenRef.current);
			if (effectiveToken) {
				tokenRef.current = effectiveToken;
				setTokenState(effectiveToken);
			}
			const diag = loadDiscordTokenDiagnostics();
			recordDebugAction(
				`Discordモード: 接続試行 トークン長さ${effectiveToken.length} 保存値長さ${diag.length} 接頭辞${diag.hadPrefix ? 'あり' : 'なし'} 引用符${diag.hadQuotes ? 'あり' : 'なし'} 空白${diag.hadWhitespace ? 'あり' : 'なし'}`,
			);
			try {
				setStatus('接続中…');
				const me = (await discordApi(effectiveToken, '/users/@me')) as DiscordUser;
				const list = (await discordApi(effectiveToken, '/users/@me/guilds')) as Array<Guild>;
				if (!isCurrentSeq(seq)) return;
				discordSession.selfId = me.id;
				discordSession.selfUser = me;
				setSelfUser(me);
				discordSession.connected = true;
				setTokenAuthFailed(false);
				// Proven-valid token: persist it even if its shape is
				// unusual (force overrides the partial-edit guard).
				// The result is the persistence proof: ignoring it and
				// clearing the failure flag reported 接続済み while the
				// token never reached storage, so the next launch had
				// no token (build32 NG).
				tokenSaveFailedRef.current = !saveDiscordToken(effectiveToken, {force: true});
				if (tokenSaveFailedRef.current) {
					recordDebugError(
						'Discordモード トークン保存',
						new Error('接続できたトークンを保存できませんでした（次回起動時に保持されません）'),
					);
				}
				recordDebugAction(`Discordモード: 接続 ${userDisplayName(me)} サーバー${list.length}件`);
				setGuilds(list);
				void connectDiscordVoiceGateway(effectiveToken, list[0]?.id).catch(() => {});
				// フレンド欄: DM可能ユーザー一覧は全サーバー分を集約し、
				// 既存DM会話も同じ欄へ出す。取得失敗は接続自体を落とさない。
				const [guildMembers, conversations] = await Promise.all([
					Promise.all(
						list.map(async (g) => ({
							guildName: g.name,
							members: (await api(`/guilds/${g.id}/members?limit=1000`).catch(() => [])) as Array<Member>,
						})),
					),
					api('/users/@me/channels').catch(() => []) as Promise<Array<DmConversation>>,
				]);
				if (!isCurrentSeq(seq)) return;
				const aggregated = dedupeDmUsers(guildMembers, me.id);
				setDmUsers(aggregated);
				setDmConversations((conversations ?? []).filter((c) => c.type === 1));
				setStatus(
					tokenSaveFailedRef.current
						? `接続済み: サーバー${list.length}件（警告: トークンを保存できませんでした。次回起動時に保持されません）`
						: `接続済み: サーバー${list.length}件・DM可能ユーザー${aggregated.length}人`,
				);
				if (list[0] && !discordSession.homeSelected) await loadGuild(list[0].id);
			} catch (e) {
				if (isCurrentSeq(seq)) {
					discordSession.connected = false;
					setStatus(`接続失敗: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
		}, [api, loadGuild]);

		useEffect(() => {
			// ログイン保持: a live session restores as-is; only a fresh
			// (never connected / disconnected) open auto-connects with the
			// saved token, never asking for it again.
			if (loadSavedToken() && !discordSession.connected) {
				void connect();
			} else if (discordSession.connected) {
				// Restored surface (時間経過後の再オープン): the guilds on
				// screen prove nothing about the token. Revalidate it so
				// a lost/invalid token surfaces as 未入力/401 with the
				// token entry shown, instead of a logged-in-looking
				// screen where history and channel moves all fail
				// (build32 NG). Transient failures keep the session.
				const token = currentToken();
				if (!token) {
					setStatus('ボットトークンが未入力です（下の入力欄から再入力してください）');
				} else {
					void discordApi(token, '/users/@me').catch((e: unknown) => {
						if (isDiscordAuthFailure(e)) {
							setTokenAuthFailed(true);
							setStatus(`接続が切れています: ${e instanceof Error ? e.message : String(e)}（トークンを再入力してください）`);
						}
					});
				}
			}
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, []);

		const openChannel = async (c: Channel) => {
			if (c.type === CHANNEL_TYPE.CATEGORY) return;
			const seq = nextSeq();
			setDmName(null);
			if (isVoiceLikeType(c.type)) {
				// ボイス参加: clicking a voice/stage channel JOINS it
				// (build32 NG: it only opened a call-shaped screen and
				// showed 未接続). The transport lives in the desktop main
				// process; Master OUT is sent, received audio plays on
				// the standard device. Clicking the joined channel again
				// just reopens the call screen.
				const gid = c.guild_id ?? guildId;
				if (!gid) {
					setStatus('ボイス参加失敗: サーバーが特定できません');
					return;
				}
				setView({kind: 'call', channelName: c.name, channelId: c.id, guildId: gid});
				const currentVoice = getDiscordVoiceState();
				if (currentVoice.phase === 'connected' && currentVoice.channelId === c.id && currentVoice.guildId === gid) {
					setStatus(`通話「${c.name}」に参加中（Discordボイス接続済み）`);
					return;
				}
				if (currentVoice.phase === 'joining' && currentVoice.channelId === c.id && currentVoice.guildId === gid) {
					setStatus(`通話「${c.name}」へ参加中…`);
					return;
				}
				setStatus(`通話「${c.name}」へ参加中…`);
				try {
					const joined = await joinDiscordVoice({token: currentToken(), guildId: gid, channelId: c.id});
					setStatus(
						joined.phase === 'connected'
							? `通話「${c.name}」に参加しました（送信はMaster OUT、受信は標準再生デバイス）`
							: `通話「${c.name}」: ${joined.error ?? joined.phase}`,
					);
				} catch (e) {
					setStatus(`ボイス参加失敗: ${e instanceof Error ? e.message : String(e)}`);
				}
				return;
			}
			if (isForumLikeType(c.type)) {
				const forumView = {
					kind: 'threads' as const,
					forumId: c.id,
					forumName: c.name,
					topic: c.topic ?? null,
					availableTags: c.available_tags ?? [],
					defaultSortOrder: c.default_sort_order ?? null,
					defaultForumLayout: c.default_forum_layout,
				};
				setView({...forumView, threads: []});
				setStatus(`「${c.name}」のスレッドを取得中…`);
				// Active threads alone hid every auto-archived (期限切れ)
				// forum post (build32 NG). Fetch both; one source failing
				// (e.g. archived 403) still shows the other.
				const [activePath, archivedPath] = discordThreadListPaths(guildId, c.id);
				const [active, archived] = await Promise.all([
					api(activePath).catch((e: unknown) => e),
					api(archivedPath).catch((e: unknown) => e),
				]);
				if (!isCurrentSeq(seq)) return;
				const activeThreads =
					active instanceof Error ? [] : ((active as {threads?: Array<Channel>}).threads ?? []);
				const archivedThreads =
					archived instanceof Error ? [] : ((archived as {threads?: Array<Channel>}).threads ?? []);
				if (active instanceof Error && archived instanceof Error) {
					setStatus(`スレッド取得失敗: ${active.message}`);
					return;
				}
				const threads = mergeDiscordThreads(activeThreads, archivedThreads, c.id);
				setView({...forumView, threads});
				setStatus(`「${c.name}」: スレッド${threads.length}件（アーカイブ済み含む）`);
				return;
			}
			setView({kind: 'chat'});
			setChannelId(c.id);
			setMessages([]);
			try {
				await fetchMessages(c.id, seq);
				if (isCurrentSeq(seq)) setStatus(`#${c.name} を表示中`);
			} catch (e) {
				if (isCurrentSeq(seq)) {
					setStatus(`履歴取得失敗: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
		};

		const openVoiceChat = async (c: Channel) => {
			const seq = nextSeq(); setDmName(null); setView({kind: 'chat'}); setChannelId(c.id); setMessages([]);
			try { await fetchMessages(c.id, seq); if (isCurrentSeq(seq)) setStatus(`「${c.name}」のインチャットを表示中`); }
			catch (e) { if (isCurrentSeq(seq)) setStatus(`インチャット取得失敗: ${e instanceof Error ? e.message : String(e)}`); }
		};
		// Chat channel links (<#id> / discord.com/channels/...): the
		// target may be a thread or a channel of another guild that is
		// not in the current list, so fetch it by id and open it through
		// the same openChannel path as the channel list (build32 NG).
		const openChannelById = async (channelId: string, linkGuildId: string | null) => {
			const known = channels.find((c) => c.id === channelId);
			if (known && (!linkGuildId || linkGuildId === guildId)) {
				await openChannel(known);
				return;
			}
			try {
				const target = (await api(`/channels/${channelId}`)) as Channel;
				const targetGuildId = target.guild_id ?? linkGuildId;
				if (targetGuildId && targetGuildId !== guildId) {
					if (!guilds.some((g) => g.id === targetGuildId)) {
						setStatus('リンク先チャンネルのサーバーへ参加していません');
						return;
					}
					await loadGuild(targetGuildId);
				}
				await openChannel(target);
			} catch (e) {
				setStatus(`チャンネル遷移失敗: ${e instanceof Error ? e.message : String(e)}`);
				recordDebugError('Discordモード チャンネル遷移', e);
			}
		};
		const onChannelLink = (channelId: string, linkGuildId: string | null) => {
			void openChannelById(channelId, linkGuildId);
		};

		// DM欄クリックでDMチャットへ遷移する: create/open the DM channel via
		// the bot API and show its chat (display name only, never ID in UI).
		const openDm = async (member: {user: DiscordUser; nick?: string | null}) => {
			const seq = nextSeq();
			try {
				const dm = (await api('/users/@me/channels', {
					method: 'POST',
					body: JSON.stringify({recipient_id: member.user.id}),
				})) as {id: string};
				if (!isCurrentSeq(seq)) return;
				setView({kind: 'chat'});
				setDmName(displayNameOf(member));
				setChannelId(dm.id);
				setMessages([]);
				setDmConversations((prev) =>
					prev.some((c) => c.id === dm.id) ? prev : [{id: dm.id, type: 1, recipients: [member.user]}, ...prev],
				);
				await fetchMessages(dm.id, seq);
				if (isCurrentSeq(seq)) setStatus(`DM「${displayNameOf(member)}」のチャットを表示中`);
			} catch (e) {
				if (isCurrentSeq(seq)) {
					setStatus(`DM遷移失敗: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
		};

		const openDmConversation = async (conversation: DmConversation) => {
			const recipient = conversation.recipients?.[0];
			const seq = nextSeq();
			setView({kind: 'chat'});
			setDmName(recipient ? userDisplayName(recipient) : 'DM');
			setChannelId(conversation.id);
			setMessages([]);
			try {
				await fetchMessages(conversation.id, seq);
				if (isCurrentSeq(seq)) setStatus(`DM「${recipient ? userDisplayName(recipient) : ''}」のチャットを表示中`);
			} catch (e) {
				if (isCurrentSeq(seq)) {
					setStatus(`履歴取得失敗: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
		};

		const openHome = () => {
			setHomeSelected(true);
			setView({kind: 'chat'});
			setStatus(
				discordSession.connected
					? `フレンド欄: DM可能ユーザー${dmUsers.length}人（クリックでDM）`
					: '未ログイン（ボットトークンで接続。表示名で表示します）',
			);
		};

		const openMemo = () => {
			nextSeq();
			setView({kind: 'memo'});
			setDmName(null);
			setStatus('個人メモ（この端末のプロファイルに保存され、送信されません）');
		};

		const editMemo = (value: string) => {
			setMemo(value);
			setMemoSaved(false);
			if (memoSaveTimerRef.current !== null) window.clearTimeout(memoSaveTimerRef.current);
			memoSaveTimerRef.current = window.setTimeout(() => {
				const saved = updateStudioProfile((profile) => {
					profile.personalMemo = value;
				});
				setMemoSaved(saved);
			}, 300);
		};

		const send = async () => {
			if (!channelId || !draft.trim() || view.kind !== 'chat') return;
			const seq = requestSeqRef.current;
			try {
				await api(`/channels/${channelId}/messages`, {
					method: 'POST',
					body: JSON.stringify({
						content: draft,
						...(replyTo
							? {message_reference: {message_id: replyTo.id, channel_id: channelId, fail_if_not_exists: false}}
							: {}),
					}),
				});
				setDraft('');
				setReplyTo(null);
				await fetchMessages(channelId, seq);
			} catch (e) {
				setStatus(`送信失敗: ${e instanceof Error ? e.message : String(e)}`);
			}
		};

		// --- Fluxer準拠チャット機能 (編集・コピー等) ---
		// Fluxer MessageActionMenu order; only actions Discord bot REST can
		// really perform (see messageActionsFor). Every action reports its
		// result in the status line and updates the local list immediately;
		// the 5s poll then reconciles with the server.
		const SUPPRESS_EMBEDS_FLAG = 4;
		const patchLocalMessage = (id: string, patch: Partial<Message>) =>
			setMessages((prev) => prev.map((m) => (m.id === id ? {...m, ...patch} : m)));
		const copyWithFeedback = async (text: string, label: string) => {
			try {
				await navigator.clipboard.writeText(text);
				setStatus(`${label}をコピーしました`);
			} catch {
				setStatus(`${label}のコピーに失敗しました`);
			}
		};
		const startEdit = (m: Message) => {
			setEditingId(m.id);
			setEditDraft(m.content);
		};
		const saveEdit = async (m: Message) => {
			if (!channelId || !editDraft.trim()) return;
			try {
				const updated = (await api(`/channels/${channelId}/messages/${m.id}`, {
					method: 'PATCH',
					body: JSON.stringify({content: editDraft}),
				})) as Message;
				patchLocalMessage(m.id, {content: updated.content ?? editDraft, edited_timestamp: updated.edited_timestamp ?? new Date().toISOString()});
				setEditingId(null);
				setStatus('メッセージを編集しました');
			} catch (e) {
				setStatus(`編集失敗: ${e instanceof Error ? e.message : String(e)}`);
			}
		};
		const deleteMessage = async (m: Message) => {
			if (!channelId) return;
			if (!window.confirm('このメッセージを削除しますか？')) return;
			try {
				await api(`/channels/${channelId}/messages/${m.id}`, {method: 'DELETE'});
				setMessages((prev) => prev.filter((x) => x.id !== m.id));
				setStatus('メッセージを削除しました');
			} catch (e) {
				setStatus(`削除失敗: ${e instanceof Error ? e.message : String(e)}`);
			}
		};
		const togglePin = async (m: Message) => {
			if (!channelId) return;
			try {
				await api(`/channels/${channelId}/pins/${m.id}`, {method: m.pinned ? 'DELETE' : 'PUT'});
				patchLocalMessage(m.id, {pinned: !m.pinned});
				setStatus(m.pinned ? 'ピン留めを解除しました' : 'メッセージをピン留めしました');
			} catch (e) {
				setStatus(`ピン留め失敗: ${e instanceof Error ? e.message : String(e)}`);
			}
		};
		const toggleReaction = async (m: Message, emoji: string) => {
			if (!channelId) return;
			const selfReacted = Boolean(m.reactions?.find((r) => r.emoji.name === emoji)?.me);
			try {
				await api(`/channels/${channelId}/messages/${m.id}/reactions/${encodeURIComponent(emoji)}/@me`, {
					method: selfReacted ? 'DELETE' : 'PUT',
				});
				patchLocalMessage(m.id, {reactions: applyReactionToggle(m.reactions, emoji, selfReacted)});
				setEmojiPickerFor(null);
			} catch (e) {
				setStatus(`リアクション失敗: ${e instanceof Error ? e.message : String(e)}`);
			}
		};
		const toggleSuppressEmbeds = async (m: Message) => {
			if (!channelId) return;
			const suppressed = Boolean((m.flags ?? 0) & SUPPRESS_EMBEDS_FLAG);
			const flags = suppressed ? (m.flags ?? 0) & ~SUPPRESS_EMBEDS_FLAG : (m.flags ?? 0) | SUPPRESS_EMBEDS_FLAG;
			try {
				await api(`/channels/${channelId}/messages/${m.id}`, {method: 'PATCH', body: JSON.stringify({flags})});
				patchLocalMessage(m.id, {flags});
				setStatus(suppressed ? '埋め込みを表示しました' : '埋め込みを非表示にしました');
			} catch (e) {
				setStatus(`埋め込み切替失敗: ${e instanceof Error ? e.message : String(e)}`);
			}
		};
		const createThreadFromMessage = async (m: Message) => {
			if (!channelId) return;
			try {
				const name = (m.content.trim() || 'スレッド').slice(0, 100);
				const created = (await api(`/channels/${channelId}/messages/${m.id}/threads`, {
					method: 'POST',
					body: JSON.stringify({name, auto_archive_duration: 1440}),
				})) as Channel;
				setStatus(`スレッド「${name}」を作成しました`);
				if (created?.id) await openChannel({...created, type: created.type ?? CHANNEL_TYPE.PUBLIC_THREAD});
			} catch (e) {
				setStatus(`スレッド作成失敗: ${e instanceof Error ? e.message : String(e)}`);
			}
		};
		const speakMessage = (m: Message) => {
			if (!m.content.trim()) return;
			window.speechSynthesis.cancel();
			window.speechSynthesis.speak(new SpeechSynthesisUtterance(m.content));
			setStatus('メッセージを読み上げ中');
		};
		const messageMenuItems = (m: Message): Array<{label: string; run: () => void}> => {
			const isOwn = discordSession.selfId !== null && m.author.id === discordSession.selfId;
			const labels: Record<string, {label: string; run: () => void}> = {
				addReaction: {label: 'リアクションを追加', run: () => setEmojiPickerFor(m.id)},
				reply: {label: '返信', run: () => setReplyTo(m)},
				createThread: {label: 'スレッドを作成', run: () => void createThreadFromMessage(m)},
				edit: {label: 'メッセージを編集', run: () => startEdit(m)},
				pin: {label: 'メッセージをピン留め', run: () => void togglePin(m)},
				unpin: {label: 'ピン留めを解除', run: () => void togglePin(m)},
				suppressEmbeds: {label: '埋め込みを非表示', run: () => void toggleSuppressEmbeds(m)},
				unsuppressEmbeds: {label: '埋め込みを表示', run: () => void toggleSuppressEmbeds(m)},
				delete: {label: 'メッセージを削除', run: () => void deleteMessage(m)},
				copyLink: {
					label: 'メッセージリンクをコピー',
					run: () => void copyWithFeedback(discordMessageLink(dmName ? null : guildId, channelId ?? '', m.id), 'メッセージリンク'),
				},
				copyText: {label: 'メッセージをコピー', run: () => void copyWithFeedback(m.content, 'メッセージ')},
				speak: {label: 'メッセージを読み上げ', run: () => speakMessage(m)},
				copyId: {label: 'メッセージIDをコピー', run: () => void copyWithFeedback(m.id, 'メッセージID')},
			};
			return messageActionsFor({
				isOwn,
				isDm: Boolean(dmName),
				pinned: Boolean(m.pinned),
				hasEmbeds: (m.embeds?.length ?? 0) > 0,
				embedsSuppressed: Boolean((m.flags ?? 0) & SUPPRESS_EMBEDS_FLAG),
			}).map((action) => labels[action]);
		};

		// New messages: poll the open chat channel (bot REST has no gateway here).
		useEffect(() => {
			if (view.kind !== 'chat' || !channelId || !currentToken()) return;
			const timer = window.setInterval(() => {
				void api(`/channels/${channelId}/messages?limit=50`)
					.then((list) => setMessages(list as Array<Message>))
					.catch((e: unknown) => {
						// Transient failures keep the current view, but an auth
						// failure (401/未入力) must surface: silent polling left
						// a logged-in-looking screen that could no longer read
						// history or move channels (build32 NG).
						if (isDiscordAuthFailure(e)) {
							setTokenAuthFailed(true);
							setStatus(`接続が切れています: ${e instanceof Error ? e.message : String(e)}（トークンを再入力してください）`);
						}
					});
			}, 5000);
			return () => window.clearInterval(timer);
		}, [api, channelId, token, view.kind]);


		// --- Discord administration (モデレーション・チャンネル管理) ---
		// Real REST through discordApi helpers; every outcome (including
		// the API failure reason) lands in the status line and the debug
		// action log. Display names only in UI/prompts.
		const runAdmin = async (label: string, action: () => Promise<unknown>, after?: () => void) => {
			try {
				await action();
				setStatus(`${label}しました`);
				recordDebugAction(`Discord管理: ${label}`);
				after?.();
			} catch (e) {
				setStatus(`${label}失敗: ${e instanceof Error ? e.message : String(e)}`);
				recordDebugError(`Discord管理 ${label}`, e);
			}
		};
		const refreshGuild = () => {
			if (guildId) void loadGuild(guildId);
		};
		const promptText = (label: string, initial = ''): string | null => {
			const value = window.prompt(label, initial);
			return value === null ? null : value.trim();
		};
		const createChannelFlow = (parent: Channel | null) => {
			if (!guildId) return;
			const name = promptText(parent ? `「${parent.name}」配下に作るチャンネル名` : '作るチャンネル名');
			if (!name) return;
			const kind = promptText('種類: テキスト / ボイス / カテゴリ', 'テキスト');
			if (kind === null) return;
			const type = kind.includes('ボイス') ? CHANNEL_TYPE.VOICE : kind.includes('カテゴリ') ? CHANNEL_TYPE.CATEGORY : CHANNEL_TYPE.TEXT;
			void runAdmin(`チャンネル「${name}」を作成`, () => createGuildChannel(currentToken(), guildId, name, type, parent?.id ?? null), refreshGuild);
		};
		const channelMenuItems = (c: Channel): Array<{label: string; run: () => void}> => {
			const items: Array<{label: string; run: () => void}> = [
				{label: '開く', run: () => void openChannel(c)},
				{label: 'チャンネルを作成', run: () => createChannelFlow(c.type === CHANNEL_TYPE.CATEGORY ? c : null)},
				{
					label: '名前・トピックを編集',
					run: () => {
						const name = promptText('新しいチャンネル名', c.name);
						if (name === null) return;
						const topic = promptText('トピック（空欄で削除）', c.topic ?? '');
						if (topic === null) return;
						void runAdmin(
							`チャンネル「${c.name}」を編集`,
							() => editChannel(currentToken(), c.id, {name: name || c.name, topic: topic || null}),
							refreshGuild,
						);
					},
				},
				{
					label: `低速モード（現在${c.rate_limit_per_user ?? 0}秒）`,
					run: () => {
						const value = promptText('低速モードの秒数（0で解除、最大21600）', String(c.rate_limit_per_user ?? 0));
						if (value === null) return;
						const seconds = Number(value);
						if (!Number.isFinite(seconds)) {
							setStatus('低速モード失敗: 秒数を数字で入力してください');
							return;
						}
						void runAdmin(`「${c.name}」の低速モードを${seconds}秒に設定`, () => setChannelSlowmode(currentToken(), c.id, seconds), refreshGuild);
					},
				},
				{
					label: '招待を作成',
					run: () =>
						void (async () => {
							try {
								const invite = await createChannelInvite(currentToken(), c.id);
								const url = `https://discord.gg/${invite.code}`;
								await navigator.clipboard.writeText(url).catch(() => {});
								setStatus(`招待を作成しました: ${url}（コピー済み）`);
								recordDebugAction(`Discord管理: 「${c.name}」の招待を作成`);
							} catch (e) {
								setStatus(`招待を作成失敗: ${e instanceof Error ? e.message : String(e)}`);
								recordDebugError('Discord管理 招待を作成', e);
							}
						})(),
				},
				{
					label: 'チャンネルを削除',
					run: () => {
						if (!window.confirm(`チャンネル「${c.name}」を削除しますか？元に戻せません。`)) return;
						void runAdmin(`チャンネル「${c.name}」を削除`, () => deleteChannel(currentToken(), c.id), refreshGuild);
					},
				},
			];
			return items;
		};
		const memberMenuItems = (m: Member): Array<{label: string; run: () => void}> => {
			const name = displayNameOf(m);
			const items: Array<{label: string; run: () => void}> = [
				{label: 'DMチャットを開く', run: () => void openDm(m)},
			];
			if (!guildId || m.user.id === discordSession.selfId) return items;
			const gid = guildId;
			const timedOut = Boolean(m.communication_disabled_until && new Date(m.communication_disabled_until).getTime() > Date.now());
			items.push(
				{
					label: timedOut ? 'タイムアウトを解除' : 'タイムアウト（10分）',
					run: () =>
						void runAdmin(
							timedOut ? `「${name}」のタイムアウトを解除` : `「${name}」をタイムアウト`,
							() => timeoutMember(currentToken(), gid, m.user.id, timedOut ? 0 : 10),
							refreshGuild,
						),
				},
				{
					label: m.mute ? 'サーバーミュートを解除' : 'サーバーミュート',
					run: () =>
						void runAdmin(`「${name}」のサーバーミュートを${m.mute ? '解除' : '有効化'}`, () =>
							setMemberServerMute(currentToken(), gid, m.user.id, !m.mute),
						refreshGuild),
				},
				{
					label: serverSpeakerMuteMenuLabel(Boolean(m.deaf)),
					run: () =>
						void runAdmin(`「${name}」のサーバースピーカーミュートを${m.deaf ? '解除' : '有効化'}`, () =>
							setMemberServerDeafen(currentToken(), gid, m.user.id, !m.deaf),
						refreshGuild),
				},
			);
			for (const voice of channels.filter((c) => isVoiceLikeType(c.type))) {
				items.push({
					label: `ボイスチャンネルへ移動: ${voice.name}`,
					run: () =>
						void runAdmin(`「${name}」をボイス「${voice.name}」へ移動`, () =>
							moveMemberToVoiceChannel(currentToken(), gid, m.user.id, voice.id),
						),
				});
			}
			items.push(
				{
					label: 'ボイスから切断',
					run: () =>
						void runAdmin(`「${name}」をボイスから切断`, () => moveMemberToVoiceChannel(currentToken(), gid, m.user.id, null)),
				},
				{
					label: 'キック',
					run: () => {
						if (!window.confirm(`「${name}」をキックしますか？`)) return;
						void runAdmin(`「${name}」をキック`, () => kickMember(currentToken(), gid, m.user.id), refreshGuild);
					},
				},
				{
					label: 'BAN',
					run: () => {
						if (!window.confirm(`「${name}」をBANしますか？`)) return;
						void runAdmin(`「${name}」をBAN`, () => banMember(currentToken(), gid, m.user.id), refreshGuild);
					},
				},
			);
			for (const role of roles.filter((r) => r.name !== '@everyone')) {
				const has = (m.roles ?? []).includes(role.id);
				items.push({
					label: has ? `ロールを剥奪: ${role.name}` : `ロールを付与: ${role.name}`,
					run: () =>
						void runAdmin(`「${name}」のロール「${role.name}」を${has ? '剥奪' : '付与'}`, () =>
							setMemberRole(currentToken(), gid, m.user.id, role.id, !has),
						refreshGuild),
				});
			}
			return items;
		};

		const disconnect = () => {
			void disconnectDiscordVoice();
			nextSeq();
			discordSession.connected = false;
			setGuilds([]); setGuildId(null); setChannels([]); setChannelId(null);
			setMembers([]); setRoles([]); setMessages([]); setDmName(null); setView({kind: 'chat'});
			setDmUsers([]); setDmConversations([]); setHomeSelected(false);
			discordSession.selfUser = null;
			setSelfUser(null);
			recordDebugAction('Discordモード: 切断');
			setStatus('切断済み（トークンは保存されたままです）');
		};

		const context = (e: React.MouseEvent, items: Array<{label: string; run: () => void}>) => {
			e.preventDefault();
			// Keep the menu inside the viewport (right/bottom edge rows).
			const x = Math.min(e.clientX, Math.max(0, window.innerWidth - 196));
			const y = Math.min(e.clientY, Math.max(0, window.innerHeight - 16 - items.length * 32));
			setMenu({x, y, items});
		};

		// Share confirmation from the real publish state (same source as
		// the Fluxer call screen), so it is correct whichever surface
		// started the share. Starting here publishes to the current call.
		const localParticipantSnapshot = Object.values(MediaEngine.participants).find((p) => p?.isLocal);
		const isSharing = Boolean(
			MediaEngine.connected && (localParticipantSnapshot?.isScreenShareEnabled || LocalVoiceState.getSelfStream()),
		);
		const startScreenShare = async () => {
			try {
				const {openScreenSharePickerModal} = await import(
					'@app/features/voice/components/modals/ScreenSharePickerModal'
				);
				await openScreenSharePickerModal();
			} catch (e) {
				setStatus(`画面共有を開始できませんでした: ${e instanceof Error ? e.message : String(e)}`);
			}
		};
		const startAudioShare = async () => {
			try {
				const {startConfiguredSoundOnlyShare} = await import('@app/features/voice/utils/ScreenShareStartFlow');
				const didStart = await startConfiguredSoundOnlyShare({sourceKind: 'app'});
				setStatus(didStart ? '音声共有中（相手側は黒画面にSound Only表示）' : '音声共有を開始できませんでした（通話中か確認してください）');
			} catch (e) {
				setStatus(`音声共有失敗: ${e instanceof Error ? e.message : String(e)}`);
			}
		};
		const stopShare = async () => {
			await MediaEngine.setScreenShareEnabled(false).catch(() => {});
			setStatus('共有を停止しました');
		};

		// Mention resolution to display names (IDs never reach the UI).
		const mentionLookup = useMemo<DiscordMentionLookup>(() => {
			const users = new Map<string, string>();
			for (const m of members) users.set(m.user.id, displayNameOf(m));
			for (const u of dmUsers) if (!users.has(u.user.id)) users.set(u.user.id, displayNameOf(u));
			for (const msg of messages) {
				users.set(msg.author.id, userDisplayName(msg.author));
				for (const mentioned of msg.mentions ?? []) users.set(mentioned.id, userDisplayName(mentioned));
			}
			return {
				users,
				channels: new Map(channels.map((c) => [c.id, c.name])),
				roles: new Map(roles.map((r) => [r.id, r.name])),
			};
		}, [members, dmUsers, messages, channels, roles]);

		const memberGroups = useMemo(() => groupMembersByHoistRole(members, roles), [members, roles]);
		const guild = guilds.find((g) => g.id === guildId);
		const channel = channels.find((c) => c.id === channelId);
		const headerTitle =
			view.kind === 'call'
				? `通話: ${view.channelName}`
				: view.kind === 'memo'
					? '個人メモ'
					: view.kind === 'threads'
						? view.forumName
						: dmName
							? `チャット: ${dmName}`
							: homeSelected
								? 'フレンド'
								: channel
									? `${isThreadType(channel.type) ? '💬' : isVoiceLikeType(channel.type) ? '🔊' : '#'} ${channel.name}`
									: 'Discordモード';
		const draftPlaceholder =
			view.kind !== 'chat'
				? 'チャットを開くと送信できます'
				: dmName
					? `${dmName} へメッセージを送信`
					: channel
						? `#${channel.name} へメッセージを送信`
						: '接続後に送信できます';
		const orderedMessages = [...messages].reverse();

		const rowStyle = (selected: boolean): React.CSSProperties => ({
			display: 'flex',
			alignItems: 'center',
			gap: 8,
			width: '100%',
			textAlign: 'left',
			padding: '6px 8px',
			borderRadius: 4,
			border: 'none',
			cursor: 'pointer',
			background: selected ? 'var(--background-modifier-selected)' : 'transparent',
			color: 'inherit',
		});
		const sectionStyle: React.CSSProperties = {
			padding: '14px 8px 4px',
			fontSize: 11,
			fontWeight: 700,
			letterSpacing: '0.04em',
			color: 'var(--text-chat-muted)',
			textTransform: 'uppercase',
		};
		const avatarImg = (user: DiscordUser, size: number) => (
			<img src={avatarUrlOf(user)} alt="" style={{width: size, height: size, borderRadius: '50%', flex: 'none'}} />
		);

		const screen = (
			<div
				role="dialog"
				aria-label="Discordモード"
				style={{position: 'fixed', top: 'var(--native-titlebar-height, 32px)', left: 0, right: 0, bottom: mixerHeight, zIndex: STUDIO_Z.discord, display: 'flex', background: 'var(--background-secondary)', color: 'var(--text-primary)'}}
				onClick={() => setMenu(null)}
				data-flx="discord.mode"
			>
				{/* server rail: home (friends column) at the Fluxer logo position */}
				<nav aria-label="サーバー" style={{width: 'var(--layout-guild-list-width)', flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: '12px 0', background: 'var(--background-secondary)', overflowY: 'auto'}} data-flx="discord.mode.rail">
					<button
						type="button"
						title="フレンド（DM可能ユーザー一覧）"
						aria-label="フレンド欄を開く"
						aria-pressed={homeSelected}
						onClick={openHome}
						style={{width: 48, height: 48, borderRadius: homeSelected ? 16 : 24, border: 'none', cursor: 'pointer', background: homeSelected ? 'var(--brand-primary)' : 'var(--guild-list-foreground)', color: homeSelected ? 'var(--text-on-brand-primary)' : 'inherit', fontSize: 20, flex: 'none'}}
						data-flx="discord.mode.rail.home"
					>
						👥
					</button>
					<div style={{width: 32, height: 2, borderRadius: 1, background: 'var(--background-modifier-accent)', flex: 'none'}} />
					{guilds.map((g) => (
						<button
							key={g.id}
							type="button"
							title={g.name}
							aria-label={`サーバー ${g.name}`}
							aria-pressed={!homeSelected && g.id === guildId}
							onClick={() => void loadGuild(g.id)}
							onContextMenu={(e) =>
								context(e, [
									{label: '開く', run: () => void loadGuild(g.id)},
									{label: '更新', run: () => void loadGuild(g.id)},
									{label: 'Discord設定', run: onOpenSettings},
								])
							}
							style={{width: 48, height: 48, borderRadius: !homeSelected && g.id === guildId ? 16 : 24, border: 'none', cursor: 'pointer', background: 'var(--guild-list-foreground)', color: 'inherit', fontWeight: 700, flex: 'none', overflow: 'hidden', padding: 0}}
							data-flx="discord.mode.rail.guild"
						>
							{g.icon ? (
								<img src={`https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=96`} alt={g.name} style={{width: '100%', height: '100%', objectFit: 'cover'}} />
							) : (
								g.name.slice(0, 2)
							)}
						</button>
					))}
					{guilds.length === 0 && <span style={{fontSize: 11, color: 'var(--text-chat-muted)', writingMode: 'vertical-rl'}}>未ログイン</span>}
				</nav>
				{/* friends column (home) or channel list + user panel */}
				<div style={{width: sidebarWidth, flex: 'none', display: 'flex', flexDirection: 'column', background: 'var(--background-secondary)'}} data-flx={homeSelected ? 'discord.mode.friends' : 'discord.mode.channels'}>
					<div style={{height: 'var(--layout-header-height)', minHeight: 'var(--layout-header-height)', display: 'flex', alignItems: 'center', padding: '0 16px', fontWeight: 700, background: 'var(--background-secondary-lighter)', borderBottom: '1px solid var(--background-modifier-accent)', overflow: 'hidden', whiteSpace: 'nowrap'}}>
						{homeSelected ? 'フレンド' : (guild?.name ?? 'Discordモード')}
					</div>
					<div style={{flex: 1, overflowY: 'auto', padding: 8}}>
						<button
							type="button"
							aria-pressed={view.kind === 'memo'}
							onClick={openMemo}
							style={{...rowStyle(view.kind === 'memo'), fontWeight: 600}}
							data-flx="discord.mode.channels.personal-memo"
						>
							📝 個人メモ
						</button>
						{homeSelected ? (
							<>
								<div style={sectionStyle}>ダイレクトメッセージ</div>
								{dmConversations.map((conversation) => {
									const recipient = conversation.recipients?.[0];
									return (
										<button
											key={conversation.id}
											type="button"
											aria-pressed={view.kind === 'chat' && conversation.id === channelId}
											onClick={() => void openDmConversation(conversation)}
											style={rowStyle(view.kind === 'chat' && conversation.id === channelId)}
											data-flx="discord.mode.friends.dm-conversation"
										>
											{recipient && avatarImg(recipient, 32)}
											<span style={{overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>
												{recipient ? userDisplayName(recipient) : 'DM'}
											</span>
										</button>
									);
								})}
								{dmConversations.length === 0 && (
									<div style={{color: 'var(--text-chat-muted)', fontSize: 13, padding: 8}}>まだDMはありません</div>
								)}
								<div style={sectionStyle}>DM可能ユーザー — {dmUsers.length}</div>
								{dmUsers.map((entry) => (
									<button
										key={entry.user.id}
										type="button"
										title={`${displayNameOf(entry)} とのDMチャットを開く（${entry.guildNames.join(' / ')}）`}
										onClick={() => void openDm(entry)}
										onContextMenu={(e) =>
											context(e, [{label: 'DMチャットを開く', run: () => void openDm(entry)}])
										}
										style={rowStyle(false)}
										data-flx="discord.mode.friends.dm-user"
									>
										{avatarImg(entry.user, 32)}
										<span style={{minWidth: 0}}>
											<span style={{display: 'block', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>
												{displayNameOf(entry)}
											</span>
											<span style={{display: 'block', fontSize: 11, color: 'var(--text-chat-muted)', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>
												{entry.guildNames.join(' / ')}
											</span>
										</span>
									</button>
								))}
								{dmUsers.length === 0 && (
									<div style={{color: 'var(--text-chat-muted)', fontSize: 13, padding: 8}}>
										接続すると全サーバーのDM可能ユーザーが表示名で集約されます
									</div>
								)}
							</>
						) : (
							<>
								{channels
									.filter((c, index, all) => {
										if (c.type === CHANNEL_TYPE.CATEGORY) return true;
										for (let i = index - 1; i >= 0; i--) {
											if (all[i].type === CHANNEL_TYPE.CATEGORY) return !collapsedCategories.has(all[i].id);
										}
										return true;
									})
									.map((c) =>
										c.type === CHANNEL_TYPE.CATEGORY ? (
											<button
												key={c.id}
												type="button"
												aria-expanded={!collapsedCategories.has(c.id)}
												onClick={() =>
													setCollapsedCategories((prev) => {
														const next = new Set(prev);
														if (next.has(c.id)) next.delete(c.id);
														else next.add(c.id);
														return next;
													})
												}
												onContextMenu={(e) => context(e, channelMenuItems(c))}
												style={{...sectionStyle, display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'transparent', cursor: 'pointer'}}
												data-flx="discord.mode.channels.category"
											>
												{collapsedCategories.has(c.id) ? '▸' : '▾'} {c.name}
											</button>
										) : (
										<div key={c.id} style={{marginLeft: isThreadType(c.type) ? 18 : 0}}>
										<div style={{display: 'flex', alignItems: 'center'}}>
										<button type="button" aria-pressed={view.kind === 'chat' && c.id === channelId && !dmName} onClick={() => void openChannel(c)} onContextMenu={(e) => context(e, channelMenuItems(c))} style={{...rowStyle(view.kind === 'chat' && c.id === channelId && !dmName), flex: 1, minWidth: 0, color: view.kind === 'chat' && c.id === channelId && !dmName ? 'inherit' : 'var(--text-chat-muted)', fontWeight: view.kind === 'chat' && c.id === channelId && !dmName ? 600 : 400}} data-flx="discord.mode.channels.channel">
											<span style={{overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>{channelGlyph(c.type)}{c.name}</span>
										</button>
										{isVoiceLikeType(c.type) && <button type="button" aria-label={`${c.name} インチャットを開く`} title="インチャット" onClick={() => void openVoiceChat(c)} style={{border: 'none', background: 'transparent', color: 'var(--text-chat-muted)', cursor: 'pointer', padding: '4px 6px'}} data-flx="discord.mode.channels.voice-chat">💬</button>}
										</div>
										{isVoiceLikeType(c.type) && voiceState.members.filter((vm) => vm.channelId === c.id).map((vm) => { const member = members.find((m) => m.user.id === vm.userId); const label = member ? displayNameOf(member) : vm.userId === voiceState.selfId && selfUser ? userDisplayName(selfUser) : 'メンバー'; return (
											<button key={vm.userId} type="button" onClick={() => member && setProfile({user: member.user, member})} style={{display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: '3px 8px 3px 28px', border: 'none', background: 'transparent', color: 'var(--text-chat-muted)', cursor: 'pointer', textAlign: 'left'}} data-flx="discord.mode.channels.voice-member">
												<span style={{width: 8, height: 8, borderRadius: '50%', flex: 'none', background: vm.speaking ? 'var(--status-online, #23a55a)' : 'transparent', boxShadow: vm.speaking ? '0 0 0 2px var(--status-online, #23a55a)' : 'none'}} />
												{member ? avatarImg(member.user, 20) : selfUser && vm.userId === voiceState.selfId ? avatarImg(selfUser, 20) : null}
												<span style={{overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>{label}</span>
												{(vm.selfMute || vm.mute) && <span aria-label="ミュート">🔇</span>}{(vm.selfDeaf || vm.deaf) && <span aria-label={SPEAKER_MUTE_LABEL} title={SPEAKER_MUTE_EXPLANATION}>🎧</span>}{vm.selfVideo && <span aria-label="ビデオ">📹</span>}{vm.selfStream && <span aria-label="画面共有">🖥</span>}
											</button>); })}
										</div>
									),
								)}
								{channels.length === 0 && <div style={{color: 'var(--text-chat-muted)', fontSize: 13, padding: 8}}>接続するとチャンネルが表示名で並びます</div>}
							</>
						)}
					</div>
					{voiceState.phase === 'connected' && <div style={{padding:'8px 10px',background:'var(--background-secondary-alt)',borderTop:'1px solid var(--background-modifier-accent)'}} data-flx="discord.mode.voice-connected-band"><div style={{color:'var(--status-online, #23a55a)',fontWeight:800,fontSize:13}}>🟢 音声接続済み</div><div style={{fontSize:12,color:'var(--text-chat-muted)',overflow:'hidden',whiteSpace:'nowrap',textOverflow:'ellipsis'}}>{channels.find((c)=>c.id===voiceState.channelId)?.name ?? 'ボイスチャンネル'} / {guild?.name ?? ''}</div></div>}
<div style={{height: 52, minHeight: 52, display: 'flex', alignItems: 'center', gap: 8, padding: '0 8px', background: 'var(--panel-control-bg)'}} data-flx="discord.mode.user-panel">
						{selfUser ? (
							<span style={{flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden'}} data-flx="discord.mode.user-panel.self">
								{avatarImg(selfUser, 32)}
								<span style={{minWidth: 0}}>
									<span style={{display: 'block', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', fontWeight: 600}}>{userDisplayName(selfUser)}</span>
									<span style={{display: 'block', fontSize: 11, color: 'var(--text-chat-muted)'}} data-flx="discord.mode.user-panel.voice-state">
									{voiceState.phase === 'connected'
										? `Discordボイス: 接続済み${voiceState.selfMute ? '（ミュート）' : ''}${voiceState.selfDeaf ? '（スピーカーミュート中）' : ''}`
										: voiceState.phase === 'joining'
											? 'Discordボイス: 参加中…'
											: voiceState.phase === 'error'
												? `Discordボイス: ${voiceState.error ?? 'エラー'}`
												: 'Discordボイス: 未接続'}
								</span>
								</span>
							</span>
						) : (
							<span style={{flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', fontWeight: 600}}>Discordモード（未ログイン）</span>
						)}
						<button type="button" aria-label="PTT有効/無効切替" aria-pressed={Keybind.isPushToTalkEnabled()} title={`PTT有効/無効切替（現在${Keybind.isPushToTalkEnabled() ? '有効・右Ctrlで送信' : '無効'}）`} onClick={() => { Keybind.toggleTransmitMode(); recordDebugAction('Discordモード: PTT有効/無効切替'); setStatus(`PTT ${Keybind.isPushToTalkEnabled() ? '有効（右Ctrlで送信）' : '無効'}`); }} style={{border: 'none', background: Keybind.isPushToTalkEnabled() ? 'rgba(35,165,90,0.25)' : 'transparent', color: Keybind.isPushToTalkEnabled() ? '#3ba55d' : 'inherit', cursor: 'pointer', display: 'flex', alignItems: 'center', padding: 4, borderRadius: 6}} data-flx="discord.mode.user-panel.ptt">
<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9.2 21.6v-7.1c0-.7-.2-1.3-.7-1.9L6.2 9.4c-.5-.7-.4-1.6.3-2.1.6-.5 1.5-.4 2 .2l1.7 1.9V4.1c0-1.1.9-2 2-2s2 .9 2 2v5.4c.5-.6 1.3-.9 2-.6.8.3 1.2 1.1 1.1 1.9.6-.3 1.4-.2 1.9.3.5.6.7 1.4.4 2.1l-1 3.4c-.7 2.7-3.1 4.6-5.9 4.6H9.2Z" /></svg>
</button>
<button type="button" aria-label="ミキサー" title="ミキサー" onClick={() => onOpenMixer?.()} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', display: 'flex', alignItems: 'center', padding: 4}} data-flx="discord.mode.user-panel.mixer">
							<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" data-flx="discord.mode.user-panel.mixer-icon">
								<line x1="6" y1="3" x2="6" y2="21" />
								<line x1="12" y1="3" x2="12" y2="21" />
								<line x1="18" y1="3" x2="18" y2="21" />
								<rect x="3.5" y="7" width="5" height="3" rx="1" fill="currentColor" stroke="none" />
								<rect x="9.5" y="13" width="5" height="3" rx="1" fill="currentColor" stroke="none" />
								<rect x="15.5" y="5" width="5" height="3" rx="1" fill="currentColor" stroke="none" />
							</svg>
						</button>
						<button type="button" aria-label="Discord設定" title="Discord設定" onClick={onOpenSettings} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}} data-flx="discord.mode.user-panel.settings">
							⚙
						</button>
						<button type="button" aria-label="Discordモードを閉じる" title="閉じる (Esc)" onClick={onClose} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}} data-flx="discord.mode.close">
							✕
						</button>
					</div>
				</div>

				{/* left column resize handle: drag (pointer capture), arrow
				    keys, double-click resets to the Fluxer default width.
				    Width persists in the studio profile. */}
				<div
					role="separator"
					aria-label="左側の幅を変更"
					aria-orientation="vertical"
					aria-valuenow={sidebarWidth}
					tabIndex={0}
					title="ドラッグで左側の幅を変更（ダブルクリックで既定に戻す）"
					style={{width: 6, flex: 'none', cursor: 'col-resize', touchAction: 'none', background: 'transparent'}}
					onPointerDown={(e) => {
						e.preventDefault();
						const startX = e.clientX;
						const startWidth = sidebarWidthRef.current;
						const target = e.currentTarget;
						target.setPointerCapture(e.pointerId);
						const move = (ev: PointerEvent) => {
							setSidebarWidth(clampDiscordSidebarWidth(startWidth + (ev.clientX - startX)));
						};
						const up = () => {
							target.removeEventListener('pointermove', move);
							target.removeEventListener('pointerup', up);
							saveDiscordSidebarWidth(sidebarWidthRef.current);
						};
						target.addEventListener('pointermove', move);
						target.addEventListener('pointerup', up);
					}}
					onDoubleClick={() => {
						setSidebarWidth(clampDiscordSidebarWidth(Number.NaN));
						saveDiscordSidebarWidth(clampDiscordSidebarWidth(Number.NaN));
					}}
					onKeyDown={(e) => {
						if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
						e.preventDefault();
						const next = clampDiscordSidebarWidth(sidebarWidthRef.current + (e.key === 'ArrowRight' ? 16 : -16));
						setSidebarWidth(next);
						saveDiscordSidebarWidth(next);
					}}
					data-flx="discord.mode.sidebar-resize"
				/>
				{/* main */}
				<main style={{flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', color: 'var(--text-chat)'}} data-flx="discord.mode.chat">
					<div style={{height: 'var(--layout-header-height)', minHeight: 'var(--layout-header-height)', display: 'flex', alignItems: 'center', gap: 8, padding: '0 16px', background: 'var(--background-secondary-lighter)', color: 'var(--text-primary)', borderBottom: '1px solid var(--background-modifier-accent)'}}>
						<strong>{headerTitle}</strong>
						{!homeSelected && channel?.topic && view.kind === 'chat' && !dmName && (
							<span style={{color: 'var(--text-chat-muted)', fontSize: 13, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', borderLeft: '1px solid var(--background-modifier-accent)', paddingLeft: 8}}>
								{channel.topic}
							</span>
						)}
						{view.kind === 'call' && <button type="button" aria-label="インチャットを開く" title="インチャット" onClick={() => { const c=channels.find((x)=>x.id===view.channelId); if(c) void openVoiceChat(c); }} style={{border:'none',background:'transparent',color:'inherit',cursor:'pointer',fontSize:16,padding:'4px 8px'}} data-flx="discord.mode.header.voice-chat">💬</button>}
						<span style={{marginLeft: 'auto', display: 'flex', gap: 4, flex: 'none'}} data-flx="discord.mode.header.actions">
							{guilds.length > 0 && (
								<>
									<button type="button" aria-label="再接続" title="再接続" onClick={() => void connect()} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 13, fontWeight: 700, padding: '4px 8px'}} data-flx="discord.mode.header.reconnect">
										再接続
									</button>
									<button type="button" aria-label="切断" title="切断" onClick={disconnect} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 13, fontWeight: 700, padding: '4px 8px'}} data-flx="discord.mode.header.disconnect">
										切断
									</button>
								</>
							)}
						</span>
					</div>
					{shouldShowDiscordTokenEntry(guilds.length, currentToken(), tokenAuthFailed) && (
						<div style={{display: 'flex', flexDirection: 'column', gap: 8, padding: 16}} data-flx="discord.mode.token-entry">
							<div style={{color: 'var(--text-chat-muted)', fontSize: 13}} role="status">{status}</div>
							<div style={{display: 'flex', gap: 8, alignItems: 'center'}}>
							<input type="password" aria-label="ボットトークン" placeholder="ボットトークン（保存され、Discord設定と共有）" value={token} autoComplete="off" onChange={(e) => setToken(e.target.value)} style={{flex: 1, minHeight: 40, padding: '8px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-textarea)', color: 'inherit'}} />
							<button type="button" disabled={!currentToken()} onClick={() => void connect()} style={{minHeight: 40, padding: '8px 16px', borderRadius: 8, border: 'none', cursor: 'pointer', background: 'var(--brand-primary)', color: 'var(--text-on-brand-primary)', fontWeight: 700}}>
									接続
								</button>
							</div>
						</div>
					)}
					{view.kind === 'call' ? (
						<div style={{flex: 1, overflowY: 'auto', padding: 24, display: 'flex', flexDirection: 'column', gap: 16, background: 'var(--background-secondary)'}} data-flx="discord.mode.call-panel">
							<div>
								<strong style={{fontSize: 20}}>🔊 {view.channelName}</strong>
								<div style={{color: 'var(--text-chat-muted)', fontSize: 13, marginTop: 4}} data-flx="discord.mode.call-panel.voice-state">
									{voiceState.phase === 'connected' && voiceState.channelId === view.channelId
										? `Discordボイス: 接続済み（送信はMaster OUTのみ、受信は標準再生デバイス、DAVE E2EE ${voiceState.daveReady ? '有効' : '鍵交換中'}）`
										: voiceState.phase === 'joining'
											? 'Discordボイス: 参加中…（ゲートウェイ→ボイスサーバー→UDPの順に接続しています）'
											: voiceState.phase === 'error'
												? `Discordボイス参加失敗: ${voiceState.error ?? '不明なエラー'}`
												: 'Discordボイス: 未接続（チャンネルをクリックすると参加します）'}
								</div>
							</div>
							<div style={{flex: 1}}>
								<div style={{display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))', gap: 12, alignContent: 'start'}} data-flx="discord.mode.call-panel.voice-members">
									{voiceState.members.filter((vm) => vm.channelId === view.channelId).map((vm) => {
										const member = members.find((m) => m.user.id === vm.userId);
										const isSelf = vm.userId === voiceState.selfId;
										const label = member ? displayNameOf(member) : isSelf && selfUser ? userDisplayName(selfUser) : 'メンバー';
										const percent = userVolumeOf(userVolumes, vm.userId);
										return (
											<div key={vm.userId} onContextMenu={(e) => member && context(e, memberMenuItems(member))} style={{display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: 170, padding: 16, borderRadius: 12, border: vm.speaking ? '3px solid var(--status-online, #23a55a)' : '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary-alt)', color: '#fff'}} data-flx="discord.mode.call-panel.voice-member">
												<button type="button" aria-label={`${label} のプロフィール詳細`} onClick={() => member && setProfile({user: member.user, member})} style={{border: 'none', background: 'transparent', padding: 0, cursor: member ? 'pointer' : 'default'}} data-flx="discord.mode.call-panel.voice-member.avatar">
													{member ? avatarImg(member.user, 72) : isSelf && selfUser ? avatarImg(selfUser, 72) : null}
												</button>
												<span style={{fontWeight: 700, textAlign: 'center'}}>
													{label}{isSelf ? '（自分）' : ''}
													{vm.mute ? '（サーバーミュート）' : vm.selfMute ? '（ミュート）' : ''}
													{speakerMuteBadgeLabel(vm)}
													{vm.speaking ? ' ●発話中' : ''}{(vm.selfVideo || vm.selfStream) ? ' 📹' : ''}
												</span>
												{!isSelf && (
													<div style={{display: 'flex', alignItems: 'center', gap: 6, width: '100%'}} data-flx="discord.mode.call-panel.voice-member.volume">
														<button type="button" aria-label={percent === 0 ? `${label} の音量を戻す` : `${label} をミュート`} title={percent === 0 ? '音量を100%に戻す' : 'このユーザーの声だけ聞こえなくする'} onClick={() => setDiscordUserVolume(vm.userId, percent === 0 ? 100 : 0)} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 15, padding: 2}} data-flx="discord.mode.call-panel.voice-member.volume-mute">
															{percent === 0 ? '🔇' : '🔊'}
														</button>
														<input type="range" aria-label={`${label} の音量`} min={USER_VOLUME_MIN_PERCENT} max={USER_VOLUME_MAX_PERCENT} step={1} value={percent} onChange={(e) => setDiscordUserVolume(vm.userId, Number(e.target.value))} style={{flex: 1, minWidth: 0}} data-flx="discord.mode.call-panel.voice-member.volume-slider" />
														<span style={{fontSize: 12, minWidth: 40, textAlign: 'right'}}>{percent}%</span>
													</div>
												)}
											</div>
										);
									})}
									{voiceState.members.filter((vm) => vm.channelId === view.channelId).length === 0 && <span style={{color: 'var(--text-chat-muted)', fontSize: 13}}>参加者はまだ表示されていません</span>}
								</div>
							</div>
							<div
								role="status"
								style={{padding: '10px 14px', borderRadius: 8, fontWeight: 700, background: isSharing ? 'var(--status-danger)' : 'var(--background-secondary-lighter)', color: isSharing ? 'var(--text-on-brand-primary)' : 'var(--text-chat-muted)'}}
								data-flx="discord.mode.call-panel.share-status"
							>
								{isSharing
									? '● 画面・音声共有中（通話へ送信中）'
									: MediaEngine.connected
										? '未共有（通話中）'
										: '未共有（通話に参加してから共有できます）'}
							</div>
							{/* Fluxer call-screen shape: one centered control bar
							    under the tiles (mute / speaker-mute / share /
							    leave), not scattered button rows. */}
							<div style={{display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center'}} data-flx="discord.mode.call-panel.voice-controls">
								<button type="button" aria-pressed={voiceState.selfMute} title="自分の声の送信を止める" onClick={() => void setDiscordVoiceSelfState({selfMute: !voiceState.selfMute})} style={{minHeight: 44, padding: '8px 16px', borderRadius: 999, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: voiceState.selfMute ? 'var(--status-danger)' : 'var(--background-secondary-lighter)', color: voiceState.selfMute ? 'var(--text-on-brand-primary)' : 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.self-mute">
									{voiceState.selfMute ? '🔇 ミュート解除' : '🎤 ミュート'}
								</button>
								<button type="button" aria-pressed={voiceState.selfDeaf} title={SPEAKER_MUTE_EXPLANATION} onClick={() => void setDiscordVoiceSelfState({selfDeaf: !voiceState.selfDeaf})} style={{minHeight: 44, padding: '8px 16px', borderRadius: 999, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: voiceState.selfDeaf ? 'var(--status-danger)' : 'var(--background-secondary-lighter)', color: voiceState.selfDeaf ? 'var(--text-on-brand-primary)' : 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.self-deafen">
									🎧 {selfSpeakerMuteButtonLabel(voiceState.selfDeaf)}
								</button>
								<button type="button" onClick={() => void startScreenShare()} style={{minHeight: 44, padding: '8px 16px', borderRadius: 999, border: 'none', cursor: 'pointer', background: 'var(--brand-primary)', color: 'var(--text-on-brand-primary)', fontWeight: 700}} data-flx="discord.mode.call-panel.screen-share">
									画面共有
								</button>
								<button type="button" title="音声だけを共有する（相手側は黒画面にSound Only表示）" onClick={() => void startAudioShare()} style={{minHeight: 44, padding: '8px 16px', borderRadius: 999, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: 'var(--background-secondary-lighter)', color: 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.audio-share">
									音声共有
								</button>
								{isSharing && (
									<button type="button" onClick={() => void stopShare()} style={{minHeight: 44, padding: '8px 16px', borderRadius: 999, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: 'transparent', color: 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.stop-share">
										共有を停止
									</button>
								)}
								<button type="button" onClick={() => setView({kind: 'chat'})} style={{minHeight: 44, padding: '8px 16px', borderRadius: 999, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: 'transparent', color: 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.back-to-chat">
									チャットに戻る
								</button>
								<button type="button" disabled={voiceState.phase !== 'connected' && voiceState.phase !== 'joining'} onClick={() => { void leaveDiscordVoice(); setStatus('ボイスチャンネルから退出しました'); }} style={{minHeight: 44, padding: '8px 16px', borderRadius: 999, border: 'none', cursor: 'pointer', background: 'var(--status-danger)', color: 'var(--text-on-brand-primary)', fontWeight: 700}} data-flx="discord.mode.call-panel.leave-voice">
									通話から退出
								</button>
							</div>
							<div>
								<div style={{fontSize: 12, fontWeight: 700, color: 'var(--text-chat-muted)', marginBottom: 8}}>メンバー（クリックでDM、右クリックで操作）</div>
								<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
									{members.slice(0, 24).map((m) => (
										<button key={m.user.id} type="button" onClick={() => void openDm(m)} onContextMenu={(e) => context(e, memberMenuItems(m))} style={{display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary-lighter)', color: 'inherit', cursor: 'pointer'}} data-flx="discord.mode.call-panel.member">
											{avatarImg(m.user, 20)}
											{displayNameOf(m)}
										</button>
									))}
									{members.length === 0 && <span style={{color: 'var(--text-chat-muted)', fontSize: 13}}>接続するとメンバーが表示名で並びます</span>}
								</div>
							</div>
						</div>
					) : view.kind === 'memo' ? (
						<div style={{flex: 1, display: 'flex', flexDirection: 'column', gap: 8, padding: 16}} data-flx="discord.mode.memo">
							<textarea
								aria-label="個人メモ"
								placeholder="個人メモ（この端末に保存され、どこへも送信されません）"
								value={memo}
								onChange={(e) => editMemo(e.target.value)}
								style={{flex: 1, resize: 'none', padding: 16, borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-textarea)', color: 'inherit', fontSize: 15, lineHeight: 1.6}}
								data-flx="discord.mode.memo.textarea"
							/>
							<div style={{color: 'var(--text-chat-muted)', fontSize: 12}}>{memoSaved ? '保存済み' : '保存中…'}</div>
						</div>
					) : view.kind === 'threads' ? (
						<ForumView
							key={view.forumId}
							forumName={view.forumName}
							topic={view.topic}
							availableTags={view.availableTags}
							defaultSortOrder={view.defaultSortOrder}
							defaultForumLayout={view.defaultForumLayout}
							threads={view.threads}
							members={members}
							onOpen={(t) => void openChannel(t)}
						/>
					) : (
						<>
							<div ref={messagesScrollRef} style={{flex: 1, overflowY: 'auto', padding: '16px 16px 8px', display: 'flex', flexDirection: 'column'}}>
								{orderedMessages.map((m, index) => {
									const prev = orderedMessages[index - 1];
									const grouped =
										prev !== undefined &&
										prev.author.id === m.author.id &&
										!m.referenced_message &&
										m.timestamp !== undefined &&
										prev.timestamp !== undefined &&
										Math.abs(new Date(m.timestamp).getTime() - new Date(prev.timestamp).getTime()) < 5 * 60 * 1000;
									return (
										<div
											key={m.id}
											onMouseEnter={() => setHoverId(m.id)}
											onMouseLeave={() => setHoverId((prev) => (prev === m.id ? null : prev))}
											onContextMenu={(e) => context(e, messageMenuItems(m))}
											style={{
												display: 'flex',
												gap: 16,
												marginTop: grouped ? 2 : 16,
												position: 'relative',
												background: hoverId === m.id ? 'var(--background-modifier-hover)' : 'transparent',
												borderRadius: 4,
											}}
											data-flx="discord.mode.chat.message"
										>
											{hoverId === m.id && editingId !== m.id && (
												<div
													style={{position: 'absolute', top: -14, right: 8, zIndex: 5, display: 'flex', borderRadius: 8, overflow: 'hidden', background: 'var(--form-surface-background)', boxShadow: '0 2px 8px rgba(0,0,0,0.35)'}}
													data-flx="discord.mode.chat.message.actions"
												>
													{[
														{label: 'リアクションを追加', glyph: '😀', run: () => setEmojiPickerFor(emojiPickerFor === m.id ? null : m.id)},
														{label: '返信', glyph: '↩', run: () => setReplyTo(m)},
														...(discordSession.selfId === m.author.id
															? [{label: 'メッセージを編集', glyph: '✏', run: () => startEdit(m)}]
															: []),
														{
															label: 'その他の操作',
															glyph: '⋯',
															run: () => {
																const rect = document.body.getBoundingClientRect();
																setMenu({x: Math.max(0, rect.width - 220), y: 64, items: messageMenuItems(m)});
															},
														},
													].map((action) => (
														<button
															key={action.label}
															type="button"
															title={action.label}
															aria-label={action.label}
															onClick={action.run}
															style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '6px 10px', fontSize: 15}}
														>
															{action.glyph}
														</button>
													))}
												</div>
											)}
											<div style={{width: 40, flex: 'none'}}>
												{!grouped && <button type="button" aria-label={`${userDisplayName(m.author)} のプロフィール詳細`} onClick={() => setProfile({user: m.author, member: members.find((x)=>x.user.id===m.author.id)})} style={{border:'none',background:'transparent',padding:0,cursor:'pointer'}} data-flx="discord.mode.chat.author-avatar">{avatarImg(m.author, 40)}</button>}
											</div>
											<div style={{flex: 1, minWidth: 0}}>
												{m.referenced_message && (
													<div style={{fontSize: 13, color: 'var(--text-chat-muted)', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>
														↩ {userDisplayName(m.referenced_message.author)}: {m.referenced_message.content}
													</div>
												)}
												{!grouped && (
													<div style={{display: 'flex', alignItems: 'baseline', gap: 8}}>
														<button type="button" onClick={() => setProfile({user: m.author, member: members.find((x)=>x.user.id===m.author.id)})} style={{border:'none',background:'transparent',color:'inherit',padding:0,cursor:'pointer',fontWeight:700}} data-flx="discord.mode.chat.author-name">{userDisplayName(m.author)}</button>
														{m.author.bot && (
															<span style={{fontSize: 10, fontWeight: 700, background: 'var(--brand-primary)', color: 'var(--text-on-brand-primary)', borderRadius: 4, padding: '1px 4px'}}>BOT</span>
														)}
														<span style={{fontSize: 12, color: 'var(--text-chat-muted)'}} title={m.timestamp}>
															{formatTimestamp(m.timestamp)}
														</span>
														{m.pinned && <span style={{fontSize: 11, color: 'var(--text-chat-muted)'}}>📌 ピン留め</span>}
													</div>
												)}
												{editingId === m.id ? (
													<div data-flx="discord.mode.chat.message.edit">
														<textarea
															aria-label="メッセージを編集"
															value={editDraft}
															autoFocus
															rows={Math.min(5, Math.max(1, editDraft.split('\n').length))}
															onChange={(e) => setEditDraft(e.target.value)}
															onKeyDown={(e) => {
																if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
																	e.preventDefault();
																	void saveEdit(m);
																} else if (e.key === 'Escape') {
																	setEditingId(null);
																}
															}}
															style={{width: '100%', boxSizing: 'border-box', padding: '8px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-textarea)', color: 'inherit', resize: 'none', fontFamily: 'inherit', fontSize: 15}}
															data-flx="discord.mode.chat.message.edit-input"
														/>
														<div style={{fontSize: 12, color: 'var(--text-chat-muted)'}}>
															Enterで保存・Escでキャンセル・Shift+Enterで改行
														</div>
													</div>
												) : (
													(systemMessageText(m) ? <div style={{lineHeight:1.45,color:'var(--text-chat-muted)'}} data-flx="discord.mode.chat.system-message">{systemMessageText(m)}{m.content ? <div>{renderBlocks(parseDiscordMarkdown(m.content, mentionLookup), m.id, onChannelLink)}</div> : null}</div> : m.content ? <div style={{lineHeight: 1.45}}>{renderBlocks(parseDiscordMarkdown(m.content, mentionLookup), m.id, onChannelLink)}</div> : null)
												)}
												{m.edited_timestamp && (
													<span style={{fontSize: 11, color: 'var(--text-chat-muted)'}} title={m.edited_timestamp}>(編集済み)</span>
												)}
												{(m.attachments ?? []).map((attachment) =>
													attachment.content_type?.startsWith('video/') ? (<video key={attachment.id} src={attachment.url} controls style={{display:'block',maxWidth:480,width:'100%',borderRadius:8,marginTop:6}} data-flx="discord.mode.chat.attachment-video" />) : attachment.content_type?.startsWith('audio/') ? (<audio key={attachment.id} src={attachment.url} controls style={{display:'block',marginTop:6}} data-flx="discord.mode.chat.attachment-audio" />) : attachment.content_type?.startsWith('image/') ? (
														<img
															key={attachment.id}
															src={attachment.url}
															alt={attachment.filename}
															style={{display: 'block', maxWidth: 400, width: '100%', borderRadius: 8, marginTop: 6}}
															data-flx="discord.mode.chat.attachment-image"
														/>
													) : (
														<HoverAnchor
															key={attachment.id}
															href={attachment.url}
															title={attachment.url}
															target="_blank"
															style={{display: 'block', marginTop: 6}}
															dataFlx="discord.mode.chat.attachment-file"
														>
															📎 {attachment.filename}
															{attachment.size ? ` (${Math.ceil(attachment.size / 1024)} KB)` : ''}
														</HoverAnchor>
													),
												)}
												{!((m.flags ?? 0) & 4) &&
													(m.embeds ?? []).map((embed, i) => (
														<EmbedView key={i} embed={embed} lookup={mentionLookup} onChannelLink={onChannelLink} />
													))}
												{m.interaction_metadata && <div style={{fontSize:12,color:'var(--text-chat-muted)',marginTop:4}} data-flx="discord.mode.chat.interaction">/{m.interaction_metadata.name ?? 'command'}{m.interaction_metadata.user ? ` — ${userDisplayName(m.interaction_metadata.user)}` : ''}</div>}
{m.webhook_id && <div style={{fontSize:11,color:'var(--text-chat-muted)'}}>Webhook</div>}
{m.poll && <div style={{border:'1px solid var(--background-modifier-accent)',borderRadius:8,padding:12,marginTop:6,maxWidth:480}} data-flx="discord.mode.chat.poll"><strong>📊 {m.poll.question?.text ?? '投票'}</strong>{(m.poll.answers??[]).map((a,i)=>{const count=m.poll?.results?.answer_counts?.find((c)=>c.id===(a.answer_id??i+1))?.count; return <div key={i} style={{marginTop:6}}>{a.poll_media?.text ?? `選択肢${i+1}`}{count!=null?` — ${count}票`:''}</div>;})}</div>}
{(m.message_snapshots??[]).map((snap,i)=><div key={i} style={{borderLeft:'3px solid var(--background-modifier-accent)',paddingLeft:10,marginTop:6,color:'var(--text-chat-muted)'}} data-flx="discord.mode.chat.forwarded"><div style={{fontSize:12}}>↪ 転送されたメッセージ</div>{snap.message.content && renderBlocks(parseDiscordMarkdown(snap.message.content, mentionLookup), `${m.id}-snap-${i}`, onChannelLink)}{(snap.message.embeds??[]).map((e,j)=><EmbedView key={j} embed={e} lookup={mentionLookup} onChannelLink={onChannelLink} />)}</div>)}
{m.thread && <button type="button" onClick={()=>void openChannel(m.thread!)} style={{marginTop:6,padding:'6px 10px',borderRadius:8,border:'1px solid var(--background-modifier-accent)',background:'var(--background-secondary-lighter)',color:'inherit',cursor:'pointer'}} data-flx="discord.mode.chat.thread-link">🧵 {m.thread.name}</button>}
{renderComponents(m.components, m.id)}
{!m.content && !systemMessageText(m) && !(m.attachments?.length) && !(m.embeds?.length) && !(m.components?.length) && !m.poll && !(m.message_snapshots?.length) && <div style={{color:'var(--text-chat-muted)',fontSize:13}} data-flx="discord.mode.chat.unsupported">未対応のメッセージ形式です（type {m.type ?? 0}）</div>}
{(m.sticker_items ?? []).map((sticker) => (
													<div key={sticker.id} style={{color: 'var(--text-chat-muted)', fontSize: 13, marginTop: 4}}>
														🏷 {sticker.name}
													</div>
												))}
												{(m.reactions?.length ?? 0) > 0 && (
													<div style={{display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6}}>
														{(m.reactions ?? []).map((reaction) => (
															<button
																key={reaction.emoji.name}
																type="button"
																aria-pressed={reaction.me}
																title={reaction.me ? 'リアクションを外す' : 'リアクションを付ける'}
																onClick={() => void toggleReaction(m, reaction.emoji.name)}
																style={{
																	display: 'flex',
																	alignItems: 'center',
																	gap: 4,
																	padding: '2px 8px',
																	borderRadius: 8,
																	cursor: 'pointer',
																	border: reaction.me ? '1px solid color-mix(in srgb, var(--brand-primary-light) 24%, var(--background-primary) 76%)' : '1px solid var(--background-modifier-accent)',
																	background: reaction.me ? 'color-mix(in srgb, var(--background-primary) 88%, var(--brand-primary-light) 12%)' : 'color-mix(in srgb, var(--background-primary) 82%, var(--background-modifier-accent) 18%)',
																	color: 'inherit',
																	fontSize: 14,
																}}
																data-flx="discord.mode.chat.message.reaction"
															>
																{reaction.emoji.id ? (
																	<img src={`https://cdn.discordapp.com/emojis/${reaction.emoji.id}.png?size=32`} alt={reaction.emoji.name} style={{height: 18}} />
																) : (
																	reaction.emoji.name
																)}
																<span style={{fontSize: 13, fontWeight: 600}}>{reaction.count}</span>
															</button>
														))}
													</div>
												)}
												{emojiPickerFor === m.id && (
													<div
														style={{display: 'flex', gap: 4, marginTop: 6, padding: 6, borderRadius: 8, background: 'var(--form-surface-background)', width: 'fit-content'}}
														data-flx="discord.mode.chat.message.emoji-picker"
													>
														{['👍', '❤️', '😂', '🎉', '😮', '😢', '🙏', '🔥'].map((emoji) => (
															<button
																key={emoji}
																type="button"
																aria-label={`リアクション ${emoji}`}
																onClick={() => void toggleReaction(m, emoji)}
																style={{border: 'none', background: 'transparent', cursor: 'pointer', fontSize: 20, padding: 4}}
															>
																{emoji}
															</button>
														))}
													</div>
												)}
											</div>
										</div>
									);
								})}
								{orderedMessages.length === 0 && (
									<div style={{color: 'var(--text-chat-muted)', fontSize: 13}}>
										{homeSelected && !dmName
											? 'フレンド欄のDM可能ユーザー、またはダイレクトメッセージから相手を選んでください'
											: 'メッセージはまだありません'}
									</div>
								)}
							</div>
							<div style={{padding: 16, paddingTop: 0}}>
								{replyTo && (
									<div
										style={{display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', borderRadius: '8px 8px 0 0', background: 'var(--background-secondary-alt)', color: 'var(--text-chat-muted)', fontSize: 13}}
										data-flx="discord.mode.chat.reply-banner"
									>
										<span style={{flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>
											{userDisplayName(replyTo.author)} へ返信中: {replyTo.content}
										</span>
										<button type="button" aria-label="返信をキャンセル" onClick={() => setReplyTo(null)} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer'}}>
											✕
										</button>
									</div>
								)}
								<textarea
									aria-label="メッセージ"
									placeholder={draftPlaceholder}
									value={draft}
									disabled={!channelId}
									rows={Math.min(5, Math.max(1, draft.split('\n').length))}
									onChange={(e) => setDraft(e.target.value)}
									onKeyDown={(e) => {
										// Fluxer準拠: Enter送信、Shift+Enter改行。
										// IME変換確定のEnterで送信しない。
										if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
											e.preventDefault();
											void send();
										} else if (e.key === 'ArrowUp' && !draft && !e.nativeEvent.isComposing) {
											// Fluxer準拠: 空欄で↑は自分の直近メッセージを編集。
											const lastOwn = [...messages].find((x) => x.author.id === discordSession.selfId);
											if (lastOwn) {
												e.preventDefault();
												startEdit(lastOwn);
											}
										} else if (e.key === 'Escape' && replyTo) {
											setReplyTo(null);
										}
									}}
									style={{width: '100%', boxSizing: 'border-box', minHeight: 44, padding: '10px 16px', borderRadius: 8, border: 'none', background: 'var(--background-textarea)', color: 'inherit', resize: 'none', fontFamily: 'inherit', fontSize: 15, lineHeight: 1.4}}
									data-flx="discord.mode.chat.composer"
								/>
							</div>
						</>
					)}
				</main>
				{/* members (guild view only; home uses the friends column) */}
				{!homeSelected && (
					<aside aria-label="メンバー" style={{width: 'var(--layout-member-list-width)', flex: 'none', background: 'var(--background-secondary-lighter)', overflowY: 'auto', padding: 8}} data-flx="discord.mode.members">
						{memberGroups.map((group) => (
							<div key={group.label}>
								<div style={sectionStyle}>
									{group.label} — {group.members.length}
								</div>
								{group.members.map((m) => (
									<button
										key={m.user.id}
										type="button"
										title={`${displayNameOf(m)} のプロフィール詳細`}
										onClick={() => setProfile({user: m.user, member: m})}
										onContextMenu={(e) =>
											context(e, memberMenuItems(m))
										}
										style={rowStyle(false)}
										data-flx="discord.mode.members.member"
									>
										{avatarImg(m.user, 32)}
										<span
											style={{
												overflow: 'hidden',
												whiteSpace: 'nowrap',
												textOverflow: 'ellipsis',
												fontWeight: 500,
												color: group.color ? `#${group.color.toString(16).padStart(6, '0')}` : 'inherit',
											}}
										>
											{displayNameOf(m)}
										</span>
										{m.user.bot && (
											<span style={{fontSize: 10, fontWeight: 700, background: 'var(--brand-primary)', color: 'var(--text-on-brand-primary)', borderRadius: 4, padding: '1px 4px', flex: 'none'}}>BOT</span>
										)}
									</button>
								))}
							</div>
						))}
						{members.length === 0 && <div style={{color: 'var(--text-chat-muted)', fontSize: 13, padding: 8}}>接続するとメンバーが表示名で並びます</div>}
					</aside>
				)}
				{profile && (
<div role="dialog" aria-label="ユーザープロフィール詳細" onClick={()=>setProfile(null)} style={{position:'fixed',inset:0,zIndex:STUDIO_Z.discordMenu,background:'rgba(0,0,0,0.45)',display:'flex',alignItems:'center',justifyContent:'center'}} data-flx="discord.mode.profile">
<div onClick={(e)=>e.stopPropagation()} style={{width:340,maxWidth:'90vw',borderRadius:12,overflow:'hidden',background:'var(--background-secondary-lighter)',color:'var(--text-primary)',boxShadow:'0 12px 40px rgba(0,0,0,0.5)'}}>
<div style={{height:64,background:profile.user.accent_color?`#${profile.user.accent_color.toString(16).padStart(6,'0')}`:'var(--brand-primary)'}} />
<div style={{padding:'0 16px 16px',marginTop:-32}}>{avatarImg(profile.user,72)}
<div style={{fontSize:20,fontWeight:800,marginTop:6}}>{profile.member?displayNameOf(profile.member):userDisplayName(profile.user)}{profile.user.bot?' 🤖':''}</div>
<div style={{color:'var(--text-chat-muted)'}}>@{profile.user.username}{profile.user.discriminator && profile.user.discriminator!=='0'?`#${profile.user.discriminator}`:''}</div>
{profile.member?.joined_at && <div style={{marginTop:10,fontSize:13}}>サーバー参加: {formatTimestamp(profile.member.joined_at)}</div>}
{profile.member?.premium_since && <div style={{fontSize:13}}>ブースト開始: {formatTimestamp(profile.member.premium_since)}</div>}
{(profile.member?.roles?.length??0)>0 && <div style={{marginTop:10,display:'flex',gap:6,flexWrap:'wrap'}}>{(profile.member?.roles??[]).map((rid)=>{const role=roles.find((r)=>r.id===rid);return role?<span key={rid} style={{padding:'2px 8px',borderRadius:999,border:'1px solid var(--background-modifier-accent)',fontSize:12,color:role.color?`#${role.color.toString(16).padStart(6,'0')}`:'inherit'}}>{role.name}</span>:null;})}</div>}
<div style={{display:'flex',gap:8,marginTop:14}}><button type="button" onClick={()=>{const m=profile.member??{user:profile.user};setProfile(null);void openDm(m);}} style={{flex:1,padding:'8px 12px',borderRadius:8,border:'none',background:'var(--brand-primary)',color:'var(--text-on-brand-primary)',fontWeight:700,cursor:'pointer'}} data-flx="discord.mode.profile.dm">DMを開く</button><button type="button" onClick={()=>setProfile(null)} style={{padding:'8px 12px',borderRadius:8,border:'1px solid var(--background-modifier-accent)',background:'transparent',color:'inherit',cursor:'pointer'}}>閉じる</button></div>
</div></div></div>)}
{menu && (
					<div role="menu" style={{position: 'fixed', ...menuPlacement({left: menu.x, top: menu.y, bottom: menu.y, right: menu.x}, {width: 220, height: Math.min(420, 16 + menu.items.length * 32)}, {width: window.innerWidth, height: window.innerHeight}), zIndex: STUDIO_Z.discordMenu, width: 220, maxHeight: 420, overflowY: 'auto', padding: 6, borderRadius: 8, background: 'var(--form-surface-background)', boxShadow: '0 8px 24px rgba(0,0,0,0.4)'}} data-flx="discord.mode.context-menu">
						{menu.items.map((item) => (
							<button key={item.label} type="button" role="menuitem" onClick={() => {item.run(); setMenu(null);}} style={{display: 'block', width: '100%', textAlign: 'left', padding: '6px 8px', border: 'none', borderRadius: 4, background: 'transparent', color: 'inherit', cursor: 'pointer'}}>
								{item.label}
							</button>
						))}
					</div>
				)}
			</div>
		);
		// Portal out of UserArea: its stacking context (z-index wrapper),
		// split-view visibility:hidden and modal inert background must not
		// confine or hide this full-screen mode. Layer scale is STUDIO_Z
		// (sheetCore): Discord 9000 < mixer 9500 < settings modal 10000,
		// aligned with the app layer scale so app layers do not cover
		// studio surfaces and intercept clicks (real-device NG).
		return createPortal(screen, document.body);
	},
);

export default DiscordMode;
