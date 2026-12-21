// SPDX-License-Identifier: AGPL-3.0-or-later

import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';

// Discord REST via the desktop main-process proxy (renderer fetch to
// discord.com is CORS-blocked for bot Authorization, which read as
// "connection failed" on the real device). Web fallback keeps direct
// fetch. Errors keep the API status/message so 401/403 stay visible.
export async function discordApi(
	token: string,
	path: string,
	init?: {method?: string; body?: string},
): Promise<unknown> {
	const proxy = getElectronAPI()?.discordApiRequest;
	if (proxy) {
		const res = await proxy({path, method: init?.method, token, body: init?.body});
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
		headers: {Authorization: `Bot ${token.trim()}`, 'Content-Type': 'application/json'},
		body: init?.body,
	});
	if (!res.ok) {
		const body = (await res.json().catch(() => null)) as {message?: string} | null;
		throw new Error(`Discord API ${res.status}${body?.message ? `: ${body.message}` : ''}`);
	}
	return res.status === 204 ? null : res.json();
}
