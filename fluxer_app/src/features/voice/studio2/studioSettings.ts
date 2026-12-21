// SPDX-License-Identifier: AGPL-3.0-or-later

import {loadStudioProfile, updateStudioProfile} from './engine';

// Single home for Discord-mode settings inside the studio profile.
// Settings changes reflect immediately in every open surface (Discord
// mode, Discord settings) through subscribeStudioSettings: same-tab
// writes dispatch a window event, other tabs arrive via the storage
// event on the profile key. The four former display-only settings
// (bot/server display name, DM same-server only, receive-follow-output)
// were removed rather than kept as dead switches; a one-time strip
// deletes them from saved profiles so no residual key survives.

export interface DiscordSettings {
	botToken: string;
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

export function loadDiscordSettings(): DiscordSettings {
	const parsed = loadStudioProfile() as {discord?: Record<string, unknown>};
	const discord = parsed.discord ?? {};
	if (LEGACY_DEAD_DISCORD_KEYS.some((key) => key in discord)) {
		updateStudioProfile((profile) => {
			profile.discord = stripDeadKeys((profile.discord as Record<string, unknown>) ?? {});
		});
	}
	return {botToken: typeof discord.botToken === 'string' ? discord.botToken : ''};
}

function notifyStudioSettingsChanged(): void {
	try {
		window.dispatchEvent(new Event(SETTINGS_EVENT));
	} catch {
		/* non-browser context */
	}
}

export function saveDiscordToken(token: string): boolean {
	const saved = updateStudioProfile((profile) => {
		profile.discord = {...stripDeadKeys((profile.discord as Record<string, unknown>) ?? {}), botToken: token.trim()};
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
