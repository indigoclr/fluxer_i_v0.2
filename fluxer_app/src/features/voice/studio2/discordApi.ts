// SPDX-License-Identifier: AGPL-3.0-or-later

import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import {normalizeDiscordToken} from './discordUiCore.mjs';

// Discord REST via the desktop main-process proxy (renderer fetch to
// discord.com is CORS-blocked for bot Authorization, which read as
// "connection failed" on the real device). Web fallback keeps direct
// fetch. Errors keep the API status/message so 401/403 stay visible.
export async function discordApi(
	token: string,
	path: string,
	init?: {method?: string; body?: string},
): Promise<unknown> {
	// Normalize at the wire boundary too (Bot/Bearer prefix, quotes,
	// wrapped-paste whitespace): sending `Bot Bot …` or `Bot "…"` was a
	// 401 that looked like an invalid token. An empty token is reported
	// as 未入力 instead of being sent as `Bot ` for a misleading 401.
	const normalizedToken = normalizeDiscordToken(token);
	if (!normalizedToken) {
		throw new Error('Discord API: ボットトークンが未入力です（Discord設定で入力してください）');
	}
	const proxy = getElectronAPI()?.discordApiRequest;
	if (proxy) {
		const res = await proxy({path, method: init?.method, token: normalizedToken, body: init?.body});
		if (res.status < 200 || res.status >= 300) {
			const body = res.body as {message?: string} | null;
			throw new Error(
				`Discord API ${res.status}${body?.message ? `: ${body.message}` : ''}${res.status === 403 ? '（ボットの権限不足）' : ''}${res.status === 401 ? '（トークン無効）' : ''}`,
			);
		}
		return res.body;
	}
	const res = await fetch(`https://discord.com/api/v10${path}`, {
		method: init?.method,
		headers: {Authorization: `Bot ${normalizedToken}`, 'Content-Type': 'application/json'},
		body: init?.body,
	});
	if (!res.ok) {
		const body = (await res.json().catch(() => null)) as {message?: string} | null;
		throw new Error(`Discord API ${res.status}${body?.message ? `: ${body.message}` : ''}`);
	}
	return res.status === 204 ? null : res.json();
}

// --- Discord administration REST (spec: モデレーション・チャンネル管理・
// ボイス移動・サーバーミュート). Every helper goes through discordApi so
// failures keep the API status/message (401 token invalid, 403 missing
// permission) and callers surface the reason in the status line instead
// of failing silently. IDs are used on the wire only, never shown.

const jsonBody = (value: Record<string, unknown>): string => JSON.stringify(value);

/** Timeout (or clear with minutes=0) via communication_disabled_until. */
export async function timeoutMember(
	token: string,
	guildId: string,
	userId: string,
	minutes: number,
): Promise<unknown> {
	const until = minutes > 0 ? new Date(Date.now() + minutes * 60_000).toISOString() : null;
	return discordApi(token, `/guilds/${guildId}/members/${userId}`, {
		method: 'PATCH',
		body: jsonBody({communication_disabled_until: until}),
	});
}

export async function kickMember(token: string, guildId: string, userId: string): Promise<unknown> {
	return discordApi(token, `/guilds/${guildId}/members/${userId}`, {method: 'DELETE'});
}

export async function banMember(
	token: string,
	guildId: string,
	userId: string,
	deleteMessageSeconds = 0,
): Promise<unknown> {
	return discordApi(token, `/guilds/${guildId}/bans/${userId}`, {
		method: 'PUT',
		body: jsonBody({delete_message_seconds: deleteMessageSeconds}),
	});
}

/** Server mute/deafen state of a member (voice). */
export async function setMemberServerMute(
	token: string,
	guildId: string,
	userId: string,
	mute: boolean,
): Promise<unknown> {
	return discordApi(token, `/guilds/${guildId}/members/${userId}`, {
		method: 'PATCH',
		body: jsonBody({mute}),
	});
}

export async function setMemberServerDeafen(
	token: string,
	guildId: string,
	userId: string,
	deaf: boolean,
): Promise<unknown> {
	return discordApi(token, `/guilds/${guildId}/members/${userId}`, {
		method: 'PATCH',
		body: jsonBody({deaf}),
	});
}

/** Move a member to a voice channel, or disconnect with channelId=null. */
export async function moveMemberToVoiceChannel(
	token: string,
	guildId: string,
	userId: string,
	channelId: string | null,
): Promise<unknown> {
	return discordApi(token, `/guilds/${guildId}/members/${userId}`, {
		method: 'PATCH',
		body: jsonBody({channel_id: channelId}),
	});
}

export async function createGuildChannel(
	token: string,
	guildId: string,
	name: string,
	type: number,
	parentId?: string | null,
): Promise<unknown> {
	return discordApi(token, `/guilds/${guildId}/channels`, {
		method: 'POST',
		body: jsonBody({name, type, ...(parentId ? {parent_id: parentId} : {})}),
	});
}

export async function deleteChannel(token: string, channelId: string): Promise<unknown> {
	return discordApi(token, `/channels/${channelId}`, {method: 'DELETE'});
}

/** Edit channel name/topic (either may be omitted). */
export async function editChannel(
	token: string,
	channelId: string,
	patch: {name?: string; topic?: string | null},
): Promise<unknown> {
	return discordApi(token, `/channels/${channelId}`, {method: 'PATCH', body: jsonBody({...patch})});
}

/** Slowmode seconds (0 disables). Discord allows 0..21600. */
export async function setChannelSlowmode(
	token: string,
	channelId: string,
	seconds: number,
): Promise<unknown> {
	const clamped = Math.min(21600, Math.max(0, Math.round(seconds)));
	return discordApi(token, `/channels/${channelId}`, {
		method: 'PATCH',
		body: jsonBody({rate_limit_per_user: clamped}),
	});
}

export interface DiscordInvite {
	code: string;
}

export async function createChannelInvite(
	token: string,
	channelId: string,
	maxAgeSeconds = 86400,
): Promise<DiscordInvite> {
	return (await discordApi(token, `/channels/${channelId}/invites`, {
		method: 'POST',
		body: jsonBody({max_age: maxAgeSeconds, max_uses: 0, unique: true}),
	})) as DiscordInvite;
}

/** Grant/revoke a role on a member (display names in UI, IDs on wire). */
export async function setMemberRole(
	token: string,
	guildId: string,
	userId: string,
	roleId: string,
	grant: boolean,
): Promise<unknown> {
	return discordApi(token, `/guilds/${guildId}/members/${userId}/roles/${roleId}`, {
		method: grant ? 'PUT' : 'DELETE',
	});
}
