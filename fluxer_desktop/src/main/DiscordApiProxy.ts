// SPDX-License-Identifier: AGPL-3.0-or-later

import {ipcMain} from 'electron';

// Discord REST proxy through the main process. Renderer fetch to
// discord.com is blocked (CORS: no Access-Control-Allow-Origin for bot
// Authorization from the app origin), which made Discord mode report
// "connection failed" on the real device even with a valid token.
// Only relative API paths and GET/POST/PATCH/PUT/DELETE are accepted
// (PATCH=edit message, PUT=pin/add reaction/ban/role, DELETE=delete
// message/unpin/remove reaction — GET/POST only made Fluxer準拠の
// チャット編集・削除・リアクション physically impossible).
// The token is normalized here as the last line of defense (mirror of
// normalizeDiscordToken in discordUiCore.mjs — the desktop package
// cannot import renderer code): a pasted "Bot <token>", surrounding
// quotes or wrapped-paste whitespace must never reach the wire as
// `Bot Bot …` / `Bot "…"`, which Discord answers 401. The token is
// never stored or logged here.
export interface DiscordApiRequest {
	path: string;
	method?: string;
	token: string;
	body?: string;
}

export interface DiscordApiResponse {
	status: number;
	body: unknown;
}

export function normalizeDiscordToken(raw: unknown): string {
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

export function registerDiscordApiHandlers(): void {
	ipcMain.handle('discord-api-request', async (_event, req: DiscordApiRequest): Promise<DiscordApiResponse> => {
		if (!req || typeof req.path !== 'string' || !req.path.startsWith('/') || req.path.includes('..')) {
			throw new Error('invalid discord api path');
		}
		const token = normalizeDiscordToken(req.token);
		if (!token) {
			// Never send `Bot ` (empty) and surface Discord's 401 as if
			// the token were invalid; 未入力 is the actual cause, and it
			// is not a 401 (the renderer distinguishes 未入力 from 無効).
			return {status: 400, body: {message: 'ボットトークンが未入力です'}};
		}
		const allowed = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];
		const method = allowed.includes(req.method ?? '') ? (req.method as string) : 'GET';
		const res = await fetch(`https://discord.com/api/v10${req.path}`, {
			method,
			headers: {
				Authorization: `Bot ${token}`,
				'Content-Type': 'application/json',
				// Discord requires a bot User-Agent; the default Electron
				// UA is not a valid bot identity (08資料: Authorization +
				// User-Agent).
				'User-Agent': 'DiscordBot (https://github.com/indigoclr/fluxer_i_v0.2, 0.2)',
			},
			// PUT carries a body too (ban delete_message_seconds); dropping
			// it silently changed the request Discord received.
			body: method === 'POST' || method === 'PATCH' || method === 'PUT' ? req.body : undefined,
		});
		const body = res.status === 204 ? null : await res.json().catch(() => null);
		return {status: res.status, body};
	});
}
