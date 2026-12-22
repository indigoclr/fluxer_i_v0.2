// SPDX-License-Identifier: AGPL-3.0-or-later

export interface DiscordMentionLookup {
	users: Map<string, string>;
	channels: Map<string, string>;
	roles: Map<string, string>;
}

export type DiscordInlineNode =
	| {type: 'text'; text: string}
	| {type: 'code'; text: string}
	| {type: 'mention'; kind: 'user' | 'channel' | 'role' | 'command' | 'everyone'; id?: string; label: string}
	| {type: 'emoji'; name: string; id: string; animated: boolean}
	| {type: 'link'; label: string; url: string; children?: Array<DiscordInlineNode>}
	| {type: 'timestamp'; unix: number; style: string}
	| {type: 'bold' | 'italic' | 'underline' | 'strike' | 'spoiler'; children: Array<DiscordInlineNode>};

export type DiscordBlock =
	| {type: 'paragraph' | 'subtext'; children: Array<DiscordInlineNode>}
	| {type: 'quote'; children: Array<DiscordInlineNode>; blocks?: Array<DiscordBlock>}
	| {type: 'listItem'; depth: number; children: Array<DiscordInlineNode>}
	| {type: 'orderedListItem'; index: number; depth: number; children: Array<DiscordInlineNode>}
	| {type: 'heading'; level: number; children: Array<DiscordInlineNode>}
	| {type: 'codeBlock'; language: string; text: string};

export function parseDiscordMarkdown(content: string, lookup: DiscordMentionLookup): Array<DiscordBlock>;

export function normalizeDiscordToken(raw: string | null | undefined): string;

export function isDiscordTokenShapeValid(token: string | null | undefined): boolean;

export interface DiscordTokenDiagnostics {
	length: number;
	hadPrefix: boolean;
	hadQuotes: boolean;
	hadWhitespace: boolean;
	shapeValid: boolean;
}

export function discordTokenDiagnostics(raw: string | null | undefined): DiscordTokenDiagnostics;

export const DISCORD_SIDEBAR_MIN_WIDTH: number;
export const DISCORD_SIDEBAR_MAX_WIDTH: number;
export const DISCORD_SIDEBAR_DEFAULT_WIDTH: number;

export function clampDiscordSidebarWidth(width: number): number;

export function formatDiscordTimestamp(unixSeconds: number, style: string, nowMs?: number): string;

export interface DiscordRoleLike {
	id: string;
	name: string;
	position?: number;
	hoist?: boolean;
	color?: number;
}

export interface DiscordMemberLike {
	user: {id: string; username: string; global_name?: string | null; avatar?: string | null; bot?: boolean};
	nick?: string | null;
	roles?: Array<string>;
}

export interface DiscordMemberGroup<M extends DiscordMemberLike = DiscordMemberLike> {
	label: string;
	color: number;
	members: Array<M>;
}

export function groupMembersByHoistRole<M extends DiscordMemberLike>(
	members: Array<M>,
	roles: Array<DiscordRoleLike>,
): Array<DiscordMemberGroup<M>>;

export interface DiscordDmUser {
	user: DiscordMemberLike['user'];
	nick: string | null;
	guildNames: Array<string>;
}

export function dedupeDmUsers(
	guildMembers: Array<{guildName: string; members: Array<DiscordMemberLike>}>,
	selfId: string | null,
): Array<DiscordDmUser>;

export function avatarUrlOf(user: {id: string; avatar?: string | null}): string;

export type DiscordMessageAction =
	| 'addReaction'
	| 'reply'
	| 'createThread'
	| 'edit'
	| 'pin'
	| 'unpin'
	| 'suppressEmbeds'
	| 'unsuppressEmbeds'
	| 'delete'
	| 'copyLink'
	| 'copyText'
	| 'speak'
	| 'copyId';

export function messageActionsFor(options: {
	isOwn: boolean;
	isDm: boolean;
	pinned: boolean;
	hasEmbeds: boolean;
	embedsSuppressed: boolean;
}): Array<DiscordMessageAction>;

export function discordMessageLink(guildId: string | null, channelId: string, messageId: string): string;

export interface DiscordReaction {
	emoji: {name: string; id?: string | null};
	count: number;
	me: boolean;
}

export function applyReactionToggle(
	reactions: Array<DiscordReaction> | undefined,
	emojiName: string,
	selfReacted: boolean,
): Array<DiscordReaction>;

export function discordThreadListPaths(guildId: string, channelId: string): Array<string>;

export interface DiscordThreadLike {
	id: string;
	parent_id?: string | null;
	last_message_id?: string | null;
	thread_metadata?: {archived?: boolean};
}

export function mergeDiscordThreads<T extends DiscordThreadLike>(
	activeThreads: Array<T> | null | undefined,
	archivedThreads: Array<T> | null | undefined,
	parentChannelId: string,
): Array<T>;

export interface DiscordChannelLink {
	guildId: string | null;
	channelId: string;
	messageId: string | null;
}

export function parseDiscordChannelLink(url: string): DiscordChannelLink | null;

export function shouldShowDiscordTokenEntry(guildCount: number, token: string, authFailed?: boolean): boolean;

export function isDiscordAuthFailure(error: unknown): boolean;
