// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	clampDiscordSidebarWidth,
	discordTokenDiagnostics,
	isDiscordTokenShapeValid,
	normalizeDiscordToken,
	type DiscordTokenDiagnostics,
} from './discordUiCore.mjs';
import {loadStudioProfile, updateStudioProfile} from './engine';

// Single home for Discord-mode settings inside the studio profile.
// Settings changes reflect immediately in every open surface (Discord
// mode, Discord settings) through subscribeStudioSettings: same-tab
// writes dispatch a window event, other tabs arrive via the storage
// event on the profile key. The four former display-only settings
// (bot/server display name, DM same-server only, receive-follow-output)
// were removed rather than kept as dead switches; a one-time strip
// deletes them from saved profiles so no residual key survives.
//
// Token integrity (build31 NG: connected once, API 401 from the second
// time): the token is normalized on save AND load (Bot/Bearer prefix,
// surrounding quotes and internal whitespace from a wrapped paste are
// stripped; a corrupted saved value is rewritten normalized on load).
// A shape-valid saved token is never overwritten by a malformed value:
// both token fields save on every keystroke, so editing the field used
// to persist a partial token over the valid one — the live session
// kept working and the next open auto-connected with the partial value
// and got 401. The only override is force, used after a connect that
// just proved the token works.

export interface DiscordSettings {
	botToken: string;
	sidebarWidth: number;
}

const PROFILE_STORAGE_KEY = 'studio2-profile-v1';
const SETTINGS_EVENT = 'studio2-settings-changed';
export const LEGACY_DEAD_DISCORD_KEYS = [
	'botDisplayName',
	'serverDisplayName',
	'dmSameServerOnly',
	'receiveFollowOutputDevice',
] as const;

function stripDeadKeys(discord: Record<string, unknown>): Record<string, unknown> {
	const next = {...discord};
	for (const key of LEGACY_DEAD_DISCORD_KEYS) delete next[key];
	return next;
}

function rawDiscord(): Record<string, unknown> {
	const parsed = loadStudioProfile() as {discord?: Record<string, unknown>};
	return parsed.discord ?? {};
}

export function loadDiscordSettings(): DiscordSettings {
	const discord = rawDiscord();
	const rawToken = typeof discord.botToken === 'string' ? discord.botToken : '';
	const botToken = normalizeDiscordToken(rawToken);
	const hasDeadKeys = LEGACY_DEAD_DISCORD_KEYS.some((key) => key in discord);
	if (hasDeadKeys || botToken !== rawToken) {
		// Self-heal silently (no notify: load runs during render, and the
		// value every surface reads is already the normalized one).
		updateStudioProfile((profile) => {
			const current = stripDeadKeys((profile.discord as Record<string, unknown>) ?? {});
			profile.discord = {...current, botToken};
		});
	}
	return {
		botToken,
		sidebarWidth: clampDiscordSidebarWidth(
			typeof discord.sidebarWidth === 'number' ? discord.sidebarWidth : Number.NaN,
		),
	};
}

/** Length/prefix diagnostics of the raw saved value; never the value. */
export function loadDiscordTokenDiagnostics(): DiscordTokenDiagnostics {
	const discord = rawDiscord();
	return discordTokenDiagnostics(typeof discord.botToken === 'string' ? discord.botToken : '');
}

function notifyStudioSettingsChanged(): void {
	try {
		window.dispatchEvent(new Event(SETTINGS_EVENT));
	} catch {
		/* non-browser context */
	}
}

export function saveDiscordToken(token: string, options?: {force?: boolean}): boolean {
	const normalized = normalizeDiscordToken(token);
	if (!normalized) return true;
	if (!options?.force && !isDiscordTokenShapeValid(normalized)) {
		// Partial edit in progress: keep the proven saved token instead
		// of persisting the fragment (the 401-on-second-open cause).
		// With no valid saved token yet, fall through and store what was
		// pasted so a first-time token still persists.
		const existing = normalizeDiscordToken(
			typeof rawDiscord().botToken === 'string' ? (rawDiscord().botToken as string) : '',
		);
		if (isDiscordTokenShapeValid(existing)) return true;
	}
	const saved = updateStudioProfile((profile) => {
		profile.discord = {...stripDeadKeys((profile.discord as Record<string, unknown>) ?? {}), botToken: normalized};
	});
	if (saved) notifyStudioSettingsChanged();
	return saved;
}

/** Explicit token deletion: clears the saved token everywhere at once. */
export function deleteDiscordToken(): boolean {
	const saved = updateStudioProfile((profile) => {
		profile.discord = {...stripDeadKeys((profile.discord as Record<string, unknown>) ?? {}), botToken: ''};
	});
	if (saved) notifyStudioSettingsChanged();
	return saved;
}

/** Left column (friends/channel list) width, persisted in the profile. */
export function saveDiscordSidebarWidth(width: number): boolean {
	const saved = updateStudioProfile((profile) => {
		profile.discord = {
			...stripDeadKeys((profile.discord as Record<string, unknown>) ?? {}),
			sidebarWidth: clampDiscordSidebarWidth(width),
		};
	});
	if (saved) notifyStudioSettingsChanged();
	return saved;
}

export function subscribeStudioSettings(listener: () => void): () => void {
	const onEvent = () => listener();
	const onStorage = (event: StorageEvent) => {
		if (event.key === null || event.key === PROFILE_STORAGE_KEY) listener();
	};
	window.addEventListener(SETTINGS_EVENT, onEvent);
	window.addEventListener('storage', onStorage);
	return () => {
		window.removeEventListener(SETTINGS_EVENT, onEvent);
		window.removeEventListener('storage', onStorage);
	};
}
