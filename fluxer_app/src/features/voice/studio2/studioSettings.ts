// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	clampDiscordSidebarWidth,
	discordTokenDiagnostics,
	isDiscordTokenShapeValid,
	normalizeDiscordToken,
	type DiscordTokenDiagnostics,
} from './discordUiCore.mjs';
import {getProtectedLocalStorage} from '@app/features/platform/state/ProtectedWebStorage';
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
//
// Token persistence (build32 NG: token gone on the second launch, and
// after time passed the surface stayed logged in while every API call
// read 未入力): the shipped build deletes window.localStorage
// (ProtectedWebStorage.installBrowserStorageAccessProtection, PROD
// only), so every profile read/write through window.localStorage
// silently failed there while the in-session token kept the surface
// logged in. All token storage therefore goes through
// getProtectedLocalStorage(), never window.localStorage. The token
// also used to live only inside the studio profile JSON, which
// carries tracks / plugin params / VST state and can grow past the
// storage quota — then profile writes fail and the token silently
// never persisted, while connect() ignored the save result and
// reported 接続済み. The token now has its own small
// dedicated key, written first and verified by read-back; the profile
// copy is kept best-effort for backward compatibility. A present but
// empty dedicated key is a deletion tombstone, so a stale profile copy
// can never resurrect a deleted token. Explicit deletion is flagged
// in the change event so listeners can tell it apart from an unrelated
// settings change whose saved token merely reads empty (save failure),
// which must never wipe a token the user just typed.

export interface DiscordSettings {
	botToken: string;
	sidebarWidth: number;
}

const PROFILE_STORAGE_KEY = 'studio2-profile-v1';
export const DISCORD_TOKEN_STORAGE_KEY = 'studio2-discord-token-v1';
// Disposable debug log (debugLogger.ts owns the key): pruned first when
// storage quota blocks the token write, never the token itself.
const DEBUG_LOG_STORAGE_KEY = 'studio2-debug-log-v1';
const SETTINGS_EVENT = 'studio2-settings-changed';
export const LEGACY_DEAD_DISCORD_KEYS = [
	'botDisplayName',
	'serverDisplayName',
	'dmSameServerOnly',
	'receiveFollowOutputDevice',
] as const;

export interface StudioSettingsChange {
	/** True only for an explicit token deletion (not a save failure). */
	discordTokenDeleted?: boolean;
}

function stripDeadKeys(discord: Record<string, unknown>): Record<string, unknown> {
	const next = {...discord};
	for (const key of LEGACY_DEAD_DISCORD_KEYS) delete next[key];
	return next;
}

function rawDiscord(): Record<string, unknown> {
	const parsed = loadStudioProfile() as {discord?: Record<string, unknown>};
	return parsed.discord ?? {};
}

/**
 * Dedicated-key token: a string (possibly the empty deletion
 * tombstone) when the key exists, null when it was never written and
 * the legacy profile copy is the only source.
 */
function dedicatedToken(): string | null {
	try {
		return getProtectedLocalStorage()?.getItem(DISCORD_TOKEN_STORAGE_KEY) ?? null;
	} catch {
		return null;
	}
}

/** Write the dedicated key and verify by reading it back. */
function writeDedicatedToken(normalized: string): boolean {
	const attempt = (): boolean => {
		try {
			const storage = getProtectedLocalStorage();
			if (!storage) return false;
			storage.setItem(DISCORD_TOKEN_STORAGE_KEY, normalized);
		} catch {
			return false;
		}
		const readBack = dedicatedToken();
		if (readBack === null || readBack !== normalized) return false;
		return true;
	};
	if (attempt()) return true;
	// Quota: the debug log is disposable, the token is not. Prune it
	// and retry the exact same write once (same rule as the profile).
	try {
		getProtectedLocalStorage()?.removeItem(DEBUG_LOG_STORAGE_KEY);
	} catch {
		/* best effort */
	}
	return attempt();
}

function savedToken(): string {
	const dedicated = dedicatedToken();
	if (dedicated !== null) return normalizeDiscordToken(dedicated);
	const discord = rawDiscord();
	return normalizeDiscordToken(typeof discord.botToken === 'string' ? discord.botToken : '');
}

export function loadDiscordSettings(): DiscordSettings {
	const discord = rawDiscord();
	const dedicated = dedicatedToken();
	let rawToken = '';
	if (dedicated !== null) rawToken = dedicated;
	else if (typeof discord.botToken === 'string') rawToken = discord.botToken;
	const botToken = normalizeDiscordToken(rawToken);
	const hasDeadKeys = LEGACY_DEAD_DISCORD_KEYS.some((key) => key in discord);
	if (dedicated === null && botToken) {
		// One-time migration: legacy profile-only token moves to the
		// dedicated key so a later profile write failure cannot lose it.
		writeDedicatedToken(botToken);
	} else if (dedicated !== null && dedicated !== botToken) {
		// Self-heal a contaminated dedicated value (prefix/quotes).
		writeDedicatedToken(botToken);
	}
	if (hasDeadKeys || (dedicated === null && botToken !== rawToken)) {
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
	const dedicated = dedicatedToken();
	if (dedicated !== null) return discordTokenDiagnostics(dedicated);
	const discord = rawDiscord();
	return discordTokenDiagnostics(typeof discord.botToken === 'string' ? discord.botToken : '');
}

function notifyStudioSettingsChanged(change?: StudioSettingsChange): void {
	try {
		window.dispatchEvent(new CustomEvent<StudioSettingsChange>(SETTINGS_EVENT, {detail: change ?? {}}));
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
		if (isDiscordTokenShapeValid(savedToken())) return true;
	}
	// Dedicated key first, verified by read-back: this boolean is the
	// persistence proof callers must not ignore. The profile copy is
	// best-effort backward compatibility and never gates the result.
	const saved = writeDedicatedToken(normalized);
	updateStudioProfile((profile) => {
		profile.discord = {...stripDeadKeys((profile.discord as Record<string, unknown>) ?? {}), botToken: normalized};
	});
	if (saved) notifyStudioSettingsChanged();
	return saved;
}

/** Explicit token deletion: clears the saved token everywhere at once. */
export function deleteDiscordToken(): boolean {
	// Empty dedicated value = tombstone: load must not fall back to a
	// stale profile copy and resurrect the deleted token.
	const saved = writeDedicatedToken('');
	updateStudioProfile((profile) => {
		profile.discord = {...stripDeadKeys((profile.discord as Record<string, unknown>) ?? {}), botToken: ''};
	});
	if (saved) notifyStudioSettingsChanged({discordTokenDeleted: true});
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

export function subscribeStudioSettings(listener: (change?: StudioSettingsChange) => void): () => void {
	const onEvent = (event: Event) => {
		listener((event as CustomEvent<StudioSettingsChange>).detail ?? {});
	};
	const onStorage = (event: StorageEvent) => {
		if (event.key === DISCORD_TOKEN_STORAGE_KEY) {
			// Cross-tab: the tombstone (empty value) is an explicit
			// deletion; a removed key is not.
			listener({discordTokenDeleted: event.newValue === ''});
		} else if (event.key === null || event.key === PROFILE_STORAGE_KEY) {
			listener({});
		}
	};
	window.addEventListener(SETTINGS_EVENT, onEvent);
	window.addEventListener('storage', onStorage);
	return () => {
		window.removeEventListener(SETTINGS_EVENT, onEvent);
		window.removeEventListener('storage', onStorage);
	};
}
