// SPDX-License-Identifier: AGPL-3.0-or-later
// Discord mode UI pure logic (Fluxer準拠): Discord/Fluxer message notation
// parsing, member grouping by hoisted role, DM-able user aggregation and
// avatar URLs. No React, no network: DiscordMode.tsx renders these and
// real-device-ng-add20/add30.test.mjs execute exactly this module.
//
// Notation covered: **bold** ***bold-italic*** *italic* _italic_
// __underline__ ___underline-italic___ ~~strike~~ `code` ``code``
// ```block``` > quote >>> multi-line quote # heading - list 1. ordered
// list (nested by indent) -# subtext ||spoiler|| [label](url "title")
// <url> suppressed links, bare URLs (trailing punctuation excluded),
// \escapes, <@user> <@!user> <#channel> <@&role> </command:id>
// @everyone/@here mentions (resolved to display names, unknown IDs
// never leak), <:name:id> / <a:name:id> emoji, <t:unix:style>
// timestamps, and line breaks (each source line is its own block).
// Intraword underscores (snake_case) stay literal, as in Discord.

/**
 * Normalize a pasted bot token. The real-device 401 ("connected once,
 * 401 from the second time") came from values that only ever got
 * trim()ed: a pasted "Bot <token>" was sent as `Bot Bot <token>`,
 * surrounding quotes and internal whitespace/newlines (wrapped paste)
 * survived save/load and were sent verbatim. Strip all of those here;
 * every save/load/API path goes through this one function.
 */
export function normalizeDiscordToken(raw) {
	let value = String(raw ?? '');
	for (let i = 0; i < 4; i++) {
		const before = value;
		value = value.trim();
		if (
			value.length >= 2 &&
			((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
		) {
			value = value.slice(1, -1);
		}
		value = value.replace(/^(?:bot|bearer)\s+/i, '');
		value = value.replace(/\s+/g, '');
		if (value === before) break;
	}
	return value;
}

/** Discord bot tokens are three dot-separated base64url segments. */
export function isDiscordTokenShapeValid(token) {
	return /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{10,}$/.test(String(token ?? ''));
}

/**
 * Diagnostics for the debug log: length and contamination flags only.
 * The token value itself is never returned or logged.
 */
export function discordTokenDiagnostics(raw) {
	const value = String(raw ?? '');
	const normalized = normalizeDiscordToken(value);
	return {
		length: normalized.length,
		hadPrefix: /^\s*["']?\s*(?:bot|bearer)\s+/i.test(value),
		hadQuotes: /^\s*["']/.test(value) || /["']\s*$/.test(value),
		hadWhitespace: /\s/.test(value.trim()),
		shapeValid: isDiscordTokenShapeValid(normalized),
	};
}

export const DISCORD_SIDEBAR_MIN_WIDTH = 160;
export const DISCORD_SIDEBAR_MAX_WIDTH = 480;
export const DISCORD_SIDEBAR_DEFAULT_WIDTH = 320; // --layout-sidebar-width: 20rem

/** Left column (friends/channel list) drag width, clamped to sane bounds. */
export function clampDiscordSidebarWidth(width) {
	const value = Number(width);
	if (!Number.isFinite(value)) return DISCORD_SIDEBAR_DEFAULT_WIDTH;
	return Math.min(DISCORD_SIDEBAR_MAX_WIDTH, Math.max(DISCORD_SIDEBAR_MIN_WIDTH, Math.round(value)));
}

/**
 * Discord <t:unix:style> rendering (ja-JP). Styles: t short time,
 * T long time, d short date, D long date, f short date/time (default),
 * F long date/time, R relative. nowMs is injectable for tests.
 */
export function formatDiscordTimestamp(unixSeconds, style, nowMs = Date.now()) {
	const date = new Date(Number(unixSeconds) * 1000);
	if (Number.isNaN(date.getTime())) return '';
	if (style === 'R') {
		const diffSeconds = Math.round((date.getTime() - nowMs) / 1000);
		const abs = Math.abs(diffSeconds);
		const units = [
			[365 * 86400, '年'],
			[30 * 86400, 'か月'],
			[7 * 86400, '週間'],
			[86400, '日'],
			[3600, '時間'],
			[60, '分'],
			[1, '秒'],
		];
		for (const [size, label] of units) {
			if (abs >= size) {
				const count = Math.floor(abs / size);
				return diffSeconds < 0 ? `${count}${label}前` : `${count}${label}後`;
			}
		}
		return '今';
	}
	const options = {
		t: {hour: '2-digit', minute: '2-digit'},
		T: {hour: '2-digit', minute: '2-digit', second: '2-digit'},
		d: {year: 'numeric', month: '2-digit', day: '2-digit'},
		D: {year: 'numeric', month: 'long', day: 'numeric'},
		f: {year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit'},
		F: {weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit'},
	}[style ?? 'f'] ?? {year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit'};
	return new Intl.DateTimeFormat('ja-JP', options).format(date);
}

const INLINE_PATTERNS = [
	// Order matters: escapes, code and mentions/emoji/timestamps before
	// emphasis so their contents stay literal; *** before ** before *.
	{type: 'escape', re: /^\\([\\`*_{}[\]()#+\-.!|>~])/},
	{type: 'code', re: /^``([^`\n]+(?:`[^`\n]+)*)``/},
	{type: 'code', re: /^`([^`\n]+)`/},
	{type: 'timestamp', re: /^<t:(-?\d+)(?::([tTdDfFR]))?>/},
	{type: 'mentionUser', re: /^<@!?(\d+)>/},
	{type: 'mentionChannel', re: /^<#(\d+)>/},
	{type: 'mentionRole', re: /^<@&(\d+)>/},
	{type: 'mentionCommand', re: /^<\/([\w -]+):\d+>/},
	{type: 'emoji', re: /^<(a?):([A-Za-z0-9_]+):(\d+)>/},
	{type: 'link', re: /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/},
	{type: 'suppressedLink', re: /^<(https?:\/\/[^\s>]+)>/},
	{type: 'url', re: /^(https?:\/\/[^\s<。、，．：；！？]+)/},
	{type: 'mentionEveryone', re: /^@(everyone|here)\b/},
	{type: 'boldItalic', re: /^\*\*\*([\s\S]+?)\*\*\*/},
	{type: 'underlineItalic', re: /^___([\s\S]+?)___/},
	{type: 'bold', re: /^\*\*([\s\S]+?)\*\*/},
	{type: 'underline', re: /^__([\s\S]+?)__/},
	{type: 'strike', re: /^~~([\s\S]+?)~~/},
	{type: 'spoiler', re: /^\|\|([\s\S]+?)\|\|/},
	{type: 'italic', re: /^\*([^*\n]+?)\*/},
	{type: 'italicUnderscore', re: /^_([^_\n]+?)_/},
];

// Trailing sentence punctuation is not part of a bare URL (Discord
// excludes it; Japanese 。、 etc. included).
const URL_TRAILING_PUNCT = /[.,;:!?。、，．：；！？)\]}'"»]+$/;

function trimUrl(url) {
	let trimmed = url.replace(URL_TRAILING_PUNCT, '');
	// Keep a balanced closing paren that belongs to the URL itself.
	if (url.includes('(') && trimmed.endsWith(')') === false && url[trimmed.length] === ')') {
		trimmed += ')';
	}
	return trimmed;
}

function parseInline(text, lookup) {
	const nodes = [];
	let rest = text;
	let buffer = '';
	let prevChar = '';
	const flush = () => {
		if (buffer) nodes.push({type: 'text', text: buffer});
		buffer = '';
	};
	while (rest.length > 0) {
		let matched = null;
		for (const pattern of INLINE_PATTERNS) {
			// Intraword underscores are literal in Discord (snake_case);
			// _italic_ only starts after whitespace/punctuation/start.
			if (pattern.type === 'italicUnderscore' && /[A-Za-z0-9_]/.test(prevChar)) continue;
			const m = pattern.re.exec(rest);
			if (m) {
				matched = {pattern, m};
				break;
			}
		}
		if (!matched) {
			buffer += rest[0];
			prevChar = rest[0];
			rest = rest.slice(1);
			continue;
		}
		const {pattern, m} = matched;
		if (pattern.type === 'escape') {
			buffer += m[1];
			prevChar = m[1];
			rest = rest.slice(m[0].length);
			continue;
		}
		if (pattern.type === 'url') {
			const url = trimUrl(m[1]);
			if (url.length < m[1].length) {
				// Re-queue the punctuation as plain text after the link.
				flush();
				nodes.push({type: 'link', label: url, url});
				prevChar = url[url.length - 1] ?? '';
				rest = rest.slice(url.length);
				continue;
			}
		}
		flush();
		rest = rest.slice(m[0].length);
		prevChar = m[0][m[0].length - 1] ?? '';
		switch (pattern.type) {
			case 'code':
				nodes.push({type: 'code', text: m[1]});
				break;
			case 'timestamp':
				nodes.push({type: 'timestamp', unix: Number(m[1]), style: m[2] ?? 'f'});
				break;
			case 'mentionUser':
				nodes.push({type: 'mention', kind: 'user', label: `@${lookup.users.get(m[1]) ?? '不明なユーザー'}`, id: m[1]});
				break;
			case 'mentionChannel':
				// Keep the id: dropping it made <#id> a dead label that
				// could not be clicked through to the channel (build32 NG).
				// The label still shows the display name only.
				nodes.push({type: 'mention', kind: 'channel', label: `#${lookup.channels.get(m[1]) ?? '不明なチャンネル'}`, id: m[1]});
				break;
			case 'mentionRole':
				nodes.push({type: 'mention', kind: 'role', label: `@${lookup.roles.get(m[1]) ?? '不明なロール'}`, id: m[1]});
				break;
			case 'mentionCommand':
				nodes.push({type: 'mention', kind: 'command', label: `/${m[1]}`});
				break;
			case 'mentionEveryone':
				nodes.push({type: 'mention', kind: 'everyone', label: `@${m[1]}`});
				break;
			case 'emoji':
				nodes.push({type: 'emoji', name: m[2], id: m[3], animated: m[1] === 'a'});
				break;
			case 'link':
				nodes.push({type: 'link', label: m[1], url: m[2] ?? m[3], children: parseInline(m[1], lookup)});
				break;
			case 'suppressedLink':
			case 'url':
				nodes.push({type: 'link', label: m[1], url: m[1]});
				break;
			case 'boldItalic':
				nodes.push({
					type: 'bold',
					children: [{type: 'italic', children: parseInline(m[1], lookup)}],
				});
				break;
			case 'underlineItalic':
				nodes.push({
					type: 'underline',
					children: [{type: 'italic', children: parseInline(m[1], lookup)}],
				});
				break;
			case 'italicUnderscore':
				nodes.push({type: 'italic', children: parseInline(m[1], lookup)});
				break;
			default:
				// bold / italic / underline / strike / spoiler nest inline.
				nodes.push({type: pattern.type, children: parseInline(m[1], lookup)});
		}
	}
	flush();
	return nodes;
}

/**
 * Parse Discord message content into render blocks.
 * lookup: {users: Map<id, displayName>, channels: Map<id, name>, roles: Map<id, name>}
 */
export function parseDiscordMarkdown(content, lookup) {
	const safeLookup = {
		users: lookup?.users ?? new Map(),
		channels: lookup?.channels ?? new Map(),
		roles: lookup?.roles ?? new Map(),
	};
	const blocks = [];
	const lines = String(content ?? '').split('\n');
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (line.startsWith('```')) {
			const language = line.slice(3).trim();
			const body = [];
			i += 1;
			while (i < lines.length && !lines[i].startsWith('```')) {
				body.push(lines[i]);
				i += 1;
			}
			i += 1; // closing fence (or EOF)
			// ANSI color codes in ```ansi blocks are control sequences,
			// not text; strip them instead of showing raw escapes.
			const text = body.join('\n').replace(/\u001b\[[0-9;]*m/g, '');
			blocks.push({type: 'codeBlock', language, text});
			continue;
		}
		// >>> quotes everything after it (Discord multi-line quote).
		if (line.startsWith('>>> ')) {
			const rest = [line.slice(4), ...lines.slice(i + 1)].join('\n');
			blocks.push({type: 'quote', blocks: parseDiscordMarkdown(rest, safeLookup), children: parseInline(rest, safeLookup)});
			break;
		}
		const subtext = /^-#\s+(.*)$/.exec(line);
		if (subtext) {
			blocks.push({type: 'subtext', children: parseInline(subtext[1], safeLookup)});
			i += 1;
			continue;
		}
		const heading = /^(#{1,3})\s+(.*)$/.exec(line);
		if (heading) {
			blocks.push({type: 'heading', level: heading[1].length, children: parseInline(heading[2], safeLookup)});
			i += 1;
			continue;
		}
		if (line.startsWith('> ') || line === '>') {
			const inner = line === '>' ? '' : line.slice(2);
			blocks.push({type: 'quote', blocks: parseDiscordMarkdown(inner, safeLookup), children: parseInline(inner, safeLookup)});
			i += 1;
			continue;
		}
		const orderedItem = /^(\s*)(\d{1,3})[.)]\s+(.*)$/.exec(line);
		if (orderedItem) {
			blocks.push({
				type: 'orderedListItem',
				index: Number(orderedItem[2]),
				depth: Math.min(3, Math.floor(orderedItem[1].length / 2)),
				children: parseInline(orderedItem[3], safeLookup),
			});
			i += 1;
			continue;
		}
		const listItem = /^(\s*)[-*]\s+(.*)$/.exec(line);
		if (listItem) {
			blocks.push({
				type: 'listItem',
				depth: Math.min(3, Math.floor(listItem[1].length / 2)),
				children: parseInline(listItem[2], safeLookup),
			});
			i += 1;
			continue;
		}
		blocks.push({type: 'paragraph', children: parseInline(line, safeLookup)});
		i += 1;
	}
	return blocks;
}

const displayNameOfMember = (member) =>
	member.nick || member.user.global_name || member.user.username;

/**
 * Fluxer/Discord member column: group by the member's highest hoisted
 * role (position desc); everyone else falls into メンバー. Groups and
 * members are display-name sorted. Roles without members are omitted.
 */
export function groupMembersByHoistRole(members, roles) {
	const hoistRoles = (roles ?? [])
		.filter((r) => r.hoist)
		.slice()
		.sort((a, b) => (b.position ?? 0) - (a.position ?? 0));
	const byRoleId = new Map(hoistRoles.map((r) => [r.id, []]));
	const rest = [];
	for (const member of members ?? []) {
		const owned = new Set(member.roles ?? []);
		const top = hoistRoles.find((r) => owned.has(r.id));
		if (top) byRoleId.get(top.id).push(member);
		else rest.push(member);
	}
	const byName = (a, b) => displayNameOfMember(a).localeCompare(displayNameOfMember(b), 'ja');
	const groups = [];
	for (const role of hoistRoles) {
		const list = byRoleId.get(role.id);
		if (list.length > 0) {
			groups.push({label: role.name, color: role.color ?? 0, members: list.sort(byName)});
		}
	}
	if (rest.length > 0) groups.push({label: 'メンバー', color: 0, members: rest.sort(byName)});
	return groups;
}

/**
 * DM-able users for the friends column: every non-bot member of every
 * guild the bot joined, deduplicated by user, with the guild display
 * names they share. The bot itself (selfId) is excluded.
 */
export function dedupeDmUsers(guildMembers, selfId) {
	const byId = new Map();
	for (const {guildName, members} of guildMembers ?? []) {
		for (const member of members ?? []) {
			const user = member.user;
			if (!user || user.bot || user.id === selfId) continue;
			const existing = byId.get(user.id);
			if (existing) {
				if (!existing.guildNames.includes(guildName)) existing.guildNames.push(guildName);
			} else {
				byId.set(user.id, {user, nick: member.nick ?? null, guildNames: [guildName]});
			}
		}
	}
	return [...byId.values()].sort((a, b) =>
		(a.nick || a.user.global_name || a.user.username).localeCompare(
			b.nick || b.user.global_name || b.user.username,
			'ja',
		),
	);
}

/** Discord CDN avatar; animated hashes (a_…) are gif, missing → default. */
export function avatarUrlOf(user) {
	if (user?.avatar) {
		const ext = user.avatar.startsWith('a_') ? 'gif' : 'png';
		return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}?size=64`;
	}
	let index = 0;
	try {
		index = Number((BigInt(user?.id ?? '0') >> 22n) % 6n);
	} catch {
		index = 0;
	}
	return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

/**
 * Fluxer message actions (MessageActionMenu) that Discord bot REST can
 * actually perform, in Fluxer's menu order. Edit / suppress-embeds are
 * own-only; thread-from-message is guild-only. Actions with no bot-REST
 * equivalent (forward, crosspost, bookmark, markUnread, report, debug)
 * are deliberately absent — separated in the correspondence table,
 * never faked in the UI.
 */
export function messageActionsFor({isOwn, isDm, pinned, hasEmbeds, embedsSuppressed}) {
	const actions = ['addReaction', 'reply'];
	if (!isDm) actions.push('createThread');
	if (isOwn) actions.push('edit');
	actions.push(pinned ? 'unpin' : 'pin');
	if (isOwn && hasEmbeds) actions.push(embedsSuppressed ? 'unsuppressEmbeds' : 'suppressEmbeds');
	actions.push('delete', 'copyLink', 'copyText', 'speak', 'copyId');
	return actions;
}

/** Discord message link (コピーリンク); DM uses @me. */
export function discordMessageLink(guildId, channelId, messageId) {
	return `https://discord.com/channels/${guildId ?? '@me'}/${channelId}/${messageId}`;
}

/**
 * Local reaction-chip model after toggling the bot's own reaction.
 * Removing the last reaction drops the chip; adding a new emoji
 * creates one. Mirrors what the next poll returns from the API.
 */
export function applyReactionToggle(reactions, emojiName, selfReacted) {
	const list = (reactions ?? []).map((r) => ({...r, emoji: {...r.emoji}}));
	const index = list.findIndex((r) => r.emoji?.name === emojiName);
	if (selfReacted) {
		if (index < 0) return list;
		list[index] = {...list[index], count: list[index].count - 1, me: false};
		return list.filter((r) => r.count > 0);
	}
	if (index < 0) return [...list, {emoji: {name: emojiName}, count: 1, me: true}];
	list[index] = {...list[index], count: list[index].count + 1, me: true};
	return list;
}

/**
 * Forum/media thread listing needs BOTH endpoints: active threads alone
 * (the old code) structurally hid every auto-archived (期限切れ) post.
 * Archived public threads live under the forum channel itself.
 */
export function discordThreadListPaths(guildId, channelId) {
	return [`/guilds/${guildId}/threads/active`, `/channels/${channelId}/threads/archived/public?limit=100`];
}

/**
 * Merge active + archived thread lists for one forum channel: parent
 * filter, dedupe by id with the active copy winning (it carries the
 * live state), newest activity first (last_message_id is a snowflake,
 * so numeric order is time order).
 */
export function mergeDiscordThreads(activeThreads, archivedThreads, parentChannelId) {
	const byId = new Map();
	for (const thread of archivedThreads ?? []) {
		if (thread && thread.parent_id === parentChannelId) byId.set(thread.id, thread);
	}
	for (const thread of activeThreads ?? []) {
		if (thread && thread.parent_id === parentChannelId) byId.set(thread.id, thread);
	}
	return [...byId.values()].sort((a, b) => {
		const aId = BigInt(a.last_message_id ?? a.id ?? '0');
		const bId = BigInt(b.last_message_id ?? b.id ?? '0');
		return aId < bId ? 1 : aId > bId ? -1 : 0;
	});
}

/**
 * A discord.com/channels/<guild>/<channel>[/<message>] URL pasted in
 * chat is an internal navigation target, not an external link.
 * @me (DM) yields guildId null. Non-Discord URLs return null.
 */
export function parseDiscordChannelLink(url) {
	const match =
		/^https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/channels\/(@me|\d+)\/(\d+)(?:\/(\d+))?\/?(?:[?#].*)?$/.exec(
			String(url ?? ''),
		);
	if (!match) return null;
	return {
		guildId: match[1] === '@me' ? null : match[1],
		channelId: match[2],
		messageId: match[3] ?? null,
	};
}

/**
 * Token entry visibility: the old rule (only when no guilds) trapped
 * the user when a restored session showed guilds but the token was
 * gone — surface logged-in, every API call 未入力, and no way to
 * re-enter the token (build32 NG).
 */
export function shouldShowDiscordTokenEntry(guildCount, token, authFailed = false) {
	return guildCount === 0 || authFailed || !normalizeDiscordToken(token);
}

/** 401 / 未入力 are auth failures that must surface, never poll-silence. */
export function isDiscordAuthFailure(error) {
	const message = error instanceof Error ? error.message : String(error ?? '');
	return /Discord API 401\b/.test(message) || message.includes('ボットトークンが未入力');
}
