// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import Modal from '@app/features/ui/state/Modal';
import MediaEngine, {useMediaEngineVersion} from '@app/features/voice/engine/MediaEngineFacade';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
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
	disconnectDiscordVoice,
	getDiscordVoiceState,
	joinDiscordVoice,
	leaveDiscordVoice,
	setDiscordVoiceSelfState,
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
	thread_metadata?: {archived?: boolean; archive_timestamp?: string};
	last_message_id?: string | null;
	topic?: string | null;
	rate_limit_per_user?: number;
}
interface DiscordUser {
	id: string;
	username: string;
	global_name?: string | null;
	avatar?: string | null;
	bot?: boolean;
}
interface Member {
	user: DiscordUser;
	nick?: string | null;
	roles?: Array<string>;
	mute?: boolean;
	deaf?: boolean;
	communication_disabled_until?: string | null;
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
	footer?: {text?: string};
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
interface Message {
	id: string;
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
	| {kind: 'threads'; forumName: string; threads: Array<Channel>};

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
						<button
							key={key}
							type="button"
							onClick={() => onChannelLink(channelId, null)}
							style={{background: 'var(--markup-mention-fill)', color: 'var(--text-link)', borderRadius: 3, padding: '0 2px', fontWeight: 500, border: 'none', cursor: 'pointer', font: 'inherit'}}
							data-flx="discord.mode.chat.channel-link"
						>
							{node.label}
						</button>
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
						<a
							key={key}
							href={node.url}
							onClick={(e) => {
								e.preventDefault();
								onChannelLink(channelLink.channelId, channelLink.guildId);
							}}
							style={{color: 'var(--text-link)', cursor: 'pointer'}}
							data-flx="discord.mode.chat.channel-url-link"
						>
							{node.label}
						</a>
					);
				}
				return (
					<a key={key} href={node.url} target="_blank" rel="noreferrer" style={{color: 'var(--text-link)'}}>
						{node.label}
					</a>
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
					<a href={embed.url} target="_blank" rel="noreferrer" style={{color: 'var(--text-link)', fontWeight: 700, display: 'block', marginTop: 4}}>
						{embed.title}
					</a>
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
				setView({kind: 'threads', forumName: c.name, threads: []});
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
				setView({kind: 'threads', forumName: c.name, threads});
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
				await api(`/channels/${channelId}/messages/${m.id}/threads`, {
					method: 'POST',
					body: JSON.stringify({name, auto_archive_duration: 1440}),
				});
				setStatus(`スレッド「${name}」を作成しました`);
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
					label: m.deaf ? 'サーバー聞き取り不可を解除' : 'サーバー聞き取り不可',
					run: () =>
						void runAdmin(`「${name}」のサーバー聞き取り不可を${m.deaf ? '解除' : '有効化'}`, () =>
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
									? `# ${channel.name}`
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
										<button
											key={c.id}
											type="button"
											aria-pressed={view.kind === 'chat' && c.id === channelId && !dmName}
											onClick={() => void openChannel(c)}
											onContextMenu={(e) =>
												context(e, channelMenuItems(c))
											}
											style={{
												...rowStyle(view.kind === 'chat' && c.id === channelId && !dmName),
												color: view.kind === 'chat' && c.id === channelId && !dmName ? 'inherit' : 'var(--text-chat-muted)',
												fontWeight: view.kind === 'chat' && c.id === channelId && !dmName ? 600 : 400,
											}}
											data-flx="discord.mode.channels.channel"
										>
											<span style={{overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>
												{channelGlyph(c.type)}
												{c.name}
											</span>
										</button>
									),
								)}
								{channels.length === 0 && <div style={{color: 'var(--text-chat-muted)', fontSize: 13, padding: 8}}>接続するとチャンネルが表示名で並びます</div>}
							</>
						)}
					</div>
					<div style={{height: 52, minHeight: 52, display: 'flex', alignItems: 'center', gap: 8, padding: '0 8px', background: 'var(--panel-control-bg)'}} data-flx="discord.mode.user-panel">
						{selfUser ? (
							<span style={{flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden'}} data-flx="discord.mode.user-panel.self">
								{avatarImg(selfUser, 32)}
								<span style={{minWidth: 0}}>
									<span style={{display: 'block', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', fontWeight: 600}}>{userDisplayName(selfUser)}</span>
									<span style={{display: 'block', fontSize: 11, color: 'var(--text-chat-muted)'}} data-flx="discord.mode.user-panel.voice-state">
									{voiceState.phase === 'connected'
										? `Discordボイス: 接続済み${voiceState.selfMute ? '（ミュート）' : ''}${voiceState.selfDeaf ? '（デフン）' : ''}`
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
						{/* 右上ステータス表記は削除し、再接続・切断をここへ配置 (io build32) */}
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
							<strong style={{fontSize: 20}}>通話: {view.channelName}</strong>
							<div style={{color: 'var(--text-chat-muted)', fontSize: 13}} data-flx="discord.mode.call-panel.voice-state">
								{voiceState.phase === 'connected' && voiceState.channelId === view.channelId
									? `Discordボイス: 接続済み（送信はMaster OUTのみ、受信は標準再生デバイス、DAVE E2EE ${voiceState.daveReady ? '有効' : '鍵交換中'}）。メンバーは右欄からDM・移動・サーバーミュートを操作できます。`
									: voiceState.phase === 'joining'
										? 'Discordボイス: 参加中…（ゲートウェイ→ボイスサーバー→UDPの順に接続しています）'
										: voiceState.phase === 'error'
											? `Discordボイス参加失敗: ${voiceState.error ?? '不明なエラー'}`
											: 'Discordボイス: 未接続（チャンネルをクリックすると参加します）'}
							</div>
							<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}} data-flx="discord.mode.call-panel.voice-controls">
								<button type="button" aria-pressed={voiceState.selfMute} onClick={() => void setDiscordVoiceSelfState({selfMute: !voiceState.selfMute})} style={{minHeight: 44, padding: '8px 16px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: voiceState.selfMute ? 'var(--status-danger)' : 'var(--background-secondary-lighter)', color: voiceState.selfMute ? 'var(--text-on-brand-primary)' : 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.self-mute">
									{voiceState.selfMute ? 'ミュート解除' : 'ミュート'}
								</button>
								<button type="button" aria-pressed={voiceState.selfDeaf} onClick={() => void setDiscordVoiceSelfState({selfDeaf: !voiceState.selfDeaf})} style={{minHeight: 44, padding: '8px 16px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: voiceState.selfDeaf ? 'var(--status-danger)' : 'var(--background-secondary-lighter)', color: voiceState.selfDeaf ? 'var(--text-on-brand-primary)' : 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.self-deafen">
									{voiceState.selfDeaf ? 'デフン解除' : 'デフン'}
								</button>
								<button type="button" disabled={voiceState.phase !== 'connected' && voiceState.phase !== 'joining'} onClick={() => { void leaveDiscordVoice(); setStatus('ボイスチャンネルから退出しました'); }} style={{minHeight: 44, padding: '8px 16px', borderRadius: 8, border: 'none', cursor: 'pointer', background: 'var(--status-danger)', color: 'var(--text-on-brand-primary)', fontWeight: 700}} data-flx="discord.mode.call-panel.leave-voice">
									通話から退出
								</button>
							</div>
							<div>
								<div style={{fontSize: 12, fontWeight: 700, color: 'var(--text-chat-muted)', marginBottom: 8}}>ボイス参加中</div>
								<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}} data-flx="discord.mode.call-panel.voice-members">
									{voiceState.members.map((vm) => {
										const member = members.find((m) => m.user.id === vm.userId);
										const label = member ? displayNameOf(member) : vm.userId === voiceState.selfId && selfUser ? userDisplayName(selfUser) : 'メンバー';
										return (
											<span key={vm.userId} style={{display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', borderRadius: 8, border: vm.speaking ? '2px solid var(--status-online, #23a55a)' : '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary-lighter)'}} data-flx="discord.mode.call-panel.voice-member">
												{member ? avatarImg(member.user, 20) : null}
												{label}
												{vm.mute ? '（サーバーミュート）' : vm.selfMute ? '（ミュート）' : ''}
												{vm.deaf ? '（サーバーデフン）' : vm.selfDeaf ? '（デフン）' : ''}
												{vm.speaking ? ' ●発話中' : ''}
											</span>
										);
									})}
									{voiceState.members.length === 0 && <span style={{color: 'var(--text-chat-muted)', fontSize: 13}}>参加者はまだ表示されていません</span>}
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
							<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
								<button type="button" onClick={() => void startScreenShare()} style={{minHeight: 44, padding: '8px 16px', borderRadius: 8, border: 'none', cursor: 'pointer', background: 'var(--brand-primary)', color: 'var(--text-on-brand-primary)', fontWeight: 700}} data-flx="discord.mode.call-panel.screen-share">
									画面共有を開始（ソース選択）
								</button>
								<button type="button" onClick={() => void startAudioShare()} style={{minHeight: 44, padding: '8px 16px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: 'var(--background-secondary-lighter)', color: 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.audio-share">
									音声共有を開始（別枠）
								</button>
								<button type="button" disabled={!isSharing} onClick={() => void stopShare()} style={{minHeight: 44, padding: '8px 16px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', cursor: isSharing ? 'pointer' : 'default', background: 'transparent', color: 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.stop-share">
									共有を停止
								</button>
								<button type="button" onClick={() => setView({kind: 'chat'})} style={{minHeight: 44, padding: '8px 16px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', cursor: 'pointer', background: 'transparent', color: 'inherit', fontWeight: 700}} data-flx="discord.mode.call-panel.back-to-chat">
									チャットに戻る
								</button>
							</div>
							<div>
								<div style={{fontSize: 12, fontWeight: 700, color: 'var(--text-chat-muted)', marginBottom: 8}}>メンバー（クリックでDM）</div>
								<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
									{members.slice(0, 24).map((m) => (
										<button key={m.user.id} type="button" onClick={() => void openDm(m)} style={{display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary-lighter)', color: 'inherit', cursor: 'pointer'}} data-flx="discord.mode.call-panel.member">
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
						<div style={{flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 8}} data-flx="discord.mode.threads">
							{view.threads.map((t) => (
								<button
									key={t.id}
									type="button"
									onClick={() => void openChannel({...t, type: CHANNEL_TYPE.TEXT})}
									style={{textAlign: 'left', padding: '10px 14px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary-lighter)', color: 'inherit', cursor: 'pointer', fontWeight: 600}}
									data-flx="discord.mode.threads.thread"
								>
									💬 {t.name}{t.thread_metadata?.archived ? '（アーカイブ済み）' : ''}
								</button>
							))}
							{view.threads.length === 0 && (
								<div style={{color: 'var(--text-chat-muted)', fontSize: 13}}>アクティブなスレッドはありません</div>
							)}
						</div>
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
												{!grouped && avatarImg(m.author, 40)}
											</div>
											<div style={{flex: 1, minWidth: 0}}>
												{m.referenced_message && (
													<div style={{fontSize: 13, color: 'var(--text-chat-muted)', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>
														↩ {userDisplayName(m.referenced_message.author)}: {m.referenced_message.content}
													</div>
												)}
												{!grouped && (
													<div style={{display: 'flex', alignItems: 'baseline', gap: 8}}>
														<strong>{userDisplayName(m.author)}</strong>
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
													m.content && <div style={{lineHeight: 1.45}}>{renderBlocks(parseDiscordMarkdown(m.content, mentionLookup), m.id, onChannelLink)}</div>
												)}
												{m.edited_timestamp && (
													<span style={{fontSize: 11, color: 'var(--text-chat-muted)'}} title={m.edited_timestamp}>(編集済み)</span>
												)}
												{(m.attachments ?? []).map((attachment) =>
													attachment.content_type?.startsWith('image/') || attachment.width ? (
														<img
															key={attachment.id}
															src={attachment.url}
															alt={attachment.filename}
															style={{display: 'block', maxWidth: 400, width: '100%', borderRadius: 8, marginTop: 6}}
															data-flx="discord.mode.chat.attachment-image"
														/>
													) : (
														<a
															key={attachment.id}
															href={attachment.url}
															target="_blank"
															rel="noreferrer"
															style={{display: 'block', marginTop: 6, color: 'var(--text-link)'}}
															data-flx="discord.mode.chat.attachment-file"
														>
															📎 {attachment.filename}
															{attachment.size ? ` (${Math.ceil(attachment.size / 1024)} KB)` : ''}
														</a>
													),
												)}
												{!((m.flags ?? 0) & 4) &&
													(m.embeds ?? []).map((embed, i) => (
														<EmbedView key={i} embed={embed} lookup={mentionLookup} onChannelLink={onChannelLink} />
													))}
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
										title={`${displayNameOf(m)} とのDMチャットを開く`}
										onClick={() => void openDm(m)}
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
