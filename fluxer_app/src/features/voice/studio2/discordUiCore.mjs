// SPDX-License-Identifier: AGPL-3.0-or-later
// Discord mode UI pure logic (Fluxer準拠): Discord/Fluxer message notation
// parsing, member grouping by hoisted role, DM-able user aggregation and
// avatar URLs. No React, no network: DiscordMode.tsx renders these and
// real-device-ng-add20.test.mjs executes exactly this module.
//
// Notation covered: **bold** *italic* _italic_ __underline__ ~~strike~~
// `code` ```block``` > quote # heading - list ||spoiler|| [label](url)
// bare URLs, <@user> <@!user> <#channel> <@&role> mentions (resolved to
// display names, unknown IDs never leak), <:name:id> / <a:name:id> emoji,
// and line breaks (each source line is its own block).

const INLINE_PATTERNS = [
	// Order matters: code and mentions/emoji before emphasis so their
	// contents stay literal.
	{type: 'code', re: /^`([^`\n]+)`/},
	{type: 'mentionUser', re: /^<@!?(\d+)>/},
	{type: 'mentionChannel', re: /^<#(\d+)>/},
	{type: 'mentionRole', re: /^<@&(\d+)>/},
	{type: 'emoji', re: /^<(a?):([A-Za-z0-9_]+):(\d+)>/},
	{type: 'link', re: /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/},
	{type: 'url', re: /^(https?:\/\/[^\s<]+)/},
	{type: 'bold', re: /^\*\*([\s\S]+?)\*\*/},
	{type: 'underline', re: /^__([\s\S]+?)__/},
	{type: 'strike', re: /^~~([\s\S]+?)~~/},
	{type: 'spoiler', re: /^\|\|([\s\S]+?)\|\|/},
	{type: 'italic', re: /^\*([^*\n]+?)\*/},
	{type: 'italic', re: /^_([^_\n]+?)_/},
];

function parseInline(text, lookup) {
	const nodes = [];
	let rest = text;
	let buffer = '';
	const flush = () => {
		if (buffer) nodes.push({type: 'text', text: buffer});
		buffer = '';
	};
	while (rest.length > 0) {
		let matched = null;
		for (const pattern of INLINE_PATTERNS) {
			const m = pattern.re.exec(rest);
			if (m) {
				matched = {pattern, m};
				break;
			}
		}
		if (!matched) {
			buffer += rest[0];
			rest = rest.slice(1);
			continue;
		}
		flush();
		const {pattern, m} = matched;
		rest = rest.slice(m[0].length);
		switch (pattern.type) {
			case 'code':
				nodes.push({type: 'code', text: m[1]});
				break;
			case 'mentionUser':
				nodes.push({type: 'mention', kind: 'user', label: `@${lookup.users.get(m[1]) ?? '不明なユーザー'}`});
				break;
			case 'mentionChannel':
				nodes.push({type: 'mention', kind: 'channel', label: `#${lookup.channels.get(m[1]) ?? '不明なチャンネル'}`});
				break;
			case 'mentionRole':
				nodes.push({type: 'mention', kind: 'role', label: `@${lookup.roles.get(m[1]) ?? '不明なロール'}`});
				break;
			case 'emoji':
				nodes.push({type: 'emoji', name: m[2], id: m[3], animated: m[1] === 'a'});
				break;
			case 'link':
				nodes.push({type: 'link', label: m[1], url: m[2]});
				break;
			case 'url':
				nodes.push({type: 'link', label: m[1], url: m[1]});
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
			blocks.push({type: 'codeBlock', language, text: body.join('\n')});
			continue;
		}
		const heading = /^(#{1,3})\s+(.*)$/.exec(line);
		if (heading) {
			blocks.push({type: 'heading', level: heading[1].length, children: parseInline(heading[2], safeLookup)});
			i += 1;
			continue;
		}
		if (line.startsWith('> ')) {
			blocks.push({type: 'quote', children: parseInline(line.slice(2), safeLookup)});
			i += 1;
			continue;
		}
		const listItem = /^\s*[-*]\s+(.*)$/.exec(line);
		if (listItem) {
			blocks.push({type: 'listItem', children: parseInline(listItem[1], safeLookup)});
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
