// SPDX-License-Identifier: AGPL-3.0-or-later

import {ipcMain} from 'electron';

// Discord REST proxy through the main process. Renderer fetch to
// discord.com is blocked (CORS: no Access-Control-Allow-Origin for bot
// Authorization from the app origin), which made Discord mode report
// "connection failed" on the real device even with a valid token.
// Only relative API paths and GET/POST/PATCH/PUT/DELETE are accepted
// (PATCH=edit message, PUT=pin/add reaction, DELETE=delete message/
// unpin/remove reaction — GET/POST only made Fluxer準拠のチャット編集・
// 削除・リアクション physically impossible). The token is forwarded
// as-is and never stored or logged here.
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

export function registerDiscordApiHandlers(): void {
	ipcMain.handle('discord-api-request', async (_event, req: DiscordApiRequest): Promise<DiscordApiResponse> => {
		if (!req || typeof req.path !== 'string' || !req.path.startsWith('/') || req.path.includes('..')) {
			throw new Error('invalid discord api path');
		}
		const allowed = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];
		const method = allowed.includes(req.method ?? '') ? (req.method as string) : 'GET';
		const res = await fetch(`https://discord.com/api/v10${req.path}`, {
			method,
			headers: {Authorization: `Bot ${String(req.token ?? '').trim()}`, 'Content-Type': 'application/json'},
			body: method === 'POST' || method === 'PATCH' ? req.body : undefined,
		});
		const body = res.status === 204 ? null : await res.json().catch(() => null);
		return {status: res.status, body};
	});
}
