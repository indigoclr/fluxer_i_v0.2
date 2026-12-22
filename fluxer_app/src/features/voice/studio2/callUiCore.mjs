// SPDX-License-Identifier: AGPL-3.0-or-later

// Pure call-UI core (add42, io build35 NG): per-user receive volume,
// plain-language deafen labels, and the ASIO support foundation.
// No AudioContext / DOM here so node tests exercise the exact math
// discordVoice.ts and DiscordMode.tsx run.

// --- Per-user receive volume -------------------------------------------
// Same range and gain curve as the Fluxer call screen
// (VoiceVolumeUtils.boostedVoiceVolumePercentToTrackVolume): 0-200%,
// 100% = unity, quiet side exponential, boost side up to 4x at 200%.
// Discord's own user-volume slider is 0-200% too, so the Discord call
// panel matching Fluxer also matches what io knows from Discord.
export const USER_VOLUME_MIN_PERCENT = 0;
export const USER_VOLUME_MAX_PERCENT = 200;
export const USER_VOLUME_DEFAULT_PERCENT = 100;
const USER_VOLUME_MAX_GAIN = 4;
const QUIET_RANGE_EXPONENT = 1.2;

export function clampUserVolumePercent(value) {
	if (!Number.isFinite(value)) return USER_VOLUME_DEFAULT_PERCENT;
	return Math.max(USER_VOLUME_MIN_PERCENT, Math.min(USER_VOLUME_MAX_PERCENT, Math.round(value)));
}

export function userVolumePercentToGain(percent) {
	const clamped = clampUserVolumePercent(percent);
	if (clamped === 0) return 0;
	if (clamped <= USER_VOLUME_DEFAULT_PERCENT) {
		return 10 ** (((clamped - USER_VOLUME_DEFAULT_PERCENT) / USER_VOLUME_DEFAULT_PERCENT) * QUIET_RANGE_EXPONENT);
	}
	return USER_VOLUME_MAX_GAIN ** ((clamped - USER_VOLUME_DEFAULT_PERCENT) / (USER_VOLUME_MAX_PERCENT - USER_VOLUME_DEFAULT_PERCENT));
}

// Persisted shape: { [discordUserId]: percent } in the studio profile.
// Only non-default entries are stored, so an untouched user never
// leaves a stale 100 behind and the profile stays small.
export function sanitizeUserVolumes(raw) {
	const out = {};
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
	for (const [userId, value] of Object.entries(raw)) {
		if (!userId || typeof value !== 'number' || !Number.isFinite(value)) continue;
		const percent = clampUserVolumePercent(value);
		if (percent !== USER_VOLUME_DEFAULT_PERCENT) out[userId] = percent;
	}
	return out;
}

export function userVolumeOf(volumes, userId) {
	const value = volumes?.[userId];
	return typeof value === 'number' ? clampUserVolumePercent(value) : USER_VOLUME_DEFAULT_PERCENT;
}

export function applyUserVolume(volumes, userId, percent) {
	const next = sanitizeUserVolumes(volumes);
	const clamped = clampUserVolumePercent(percent);
	if (clamped === USER_VOLUME_DEFAULT_PERCENT) delete next[userId];
	else next[userId] = clamped;
	return next;
}

// --- Plain-language deafen labels --------------------------------------
// io (build35): 「デフンとは何か」. The word alone explains nothing, so
// every surface says what happens: スピーカーミュート = you stop hearing
// the call (and, like Discord deafen, your own voice stops too).
export const SPEAKER_MUTE_LABEL = 'スピーカーミュート';
export const SPEAKER_MUTE_EXPLANATION =
	'スピーカーミュート: 相手の声が聞こえなくなります。自分の声も送信されません（Discordのデフンと同じ動作です）';

export function selfSpeakerMuteButtonLabel(selfDeaf) {
	return selfDeaf ? 'スピーカーミュート解除' : SPEAKER_MUTE_LABEL;
}

// Badge text on a voice member tile / channel row. Server-side state
// wins over self state, matching the existing mute badge precedence.
export function speakerMuteBadgeLabel(member) {
	if (member?.deaf) return '（サーバースピーカーミュート）';
	if (member?.selfDeaf) return '（スピーカーミュート中）';
	return '';
}

export function serverSpeakerMuteMenuLabel(serverDeaf) {
	return serverDeaf ? 'サーバースピーカーミュートを解除' : 'サーバースピーカーミュート（聞こえなくする）';
}

// --- ASIO foundation -----------------------------------------------------
// Architecture facts (verified in code, add42): every input path today
// is Chromium getUserMedia / enumerateDevices (WASAPI on Windows) or
// the native WASAPI loopback endpoint listing. Chromium never exposes
// ASIO drivers, and no native addon / preload API enumerates or opens
// ASIO devices. Real ASIO input therefore needs a new native addon
// (COM driver load + bufferSwitch realtime callback + format
// conversion), main/preload PCM streaming, an engine input-source
// kind, and a StudioPanel device-list entry. This module is only the
// shared vocabulary for that work: the source-string codec (same
// `device:<kind>:<id>` shape the engine already parses), driver-list
// sanitization, and an honest support assessment. Nothing here makes
// ASIO selectable before the native path exists; assessAsioSupport
// must keep reporting unavailable until a bridge actually enumerates
// drivers, so the UI can state the reason instead of faking a choice.
export const ASIO_SOURCE_PREFIX = 'device:asio:';

export function asioSourceOf(driverId) {
	return typeof driverId === 'string' && driverId ? `${ASIO_SOURCE_PREFIX}${driverId}` : null;
}

export function parseAsioSource(source) {
	if (typeof source !== 'string' || !source.startsWith(ASIO_SOURCE_PREFIX)) return null;
	const driverId = source.slice(ASIO_SOURCE_PREFIX.length);
	return driverId ? driverId : null;
}

// Native enumeration result shape: [{id, name}] where id is the ASIO
// driver CLSID string from HKLM\SOFTWARE\ASIO. Drop malformed and
// duplicate entries; a nameless driver falls back to its id so the
// list never shows a blank row.
export function sanitizeAsioDrivers(raw) {
	if (!Array.isArray(raw)) return [];
	const seen = new Set();
	const out = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const id = typeof entry.id === 'string' ? entry.id.trim() : '';
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id;
		out.push({id, name});
	}
	return out;
}

// env: {platform: string, nativeBridge: boolean, drivers?: unknown}
// state 'available' only when a native bridge enumerated real drivers.
export function assessAsioSupport(env) {
	const platform = env?.platform ?? '';
	if (platform !== 'win32') {
		return {state: 'unsupported', drivers: [], reason: 'ASIOはWindows専用のドライバ方式のため、このOSでは使えません'};
	}
	if (!env?.nativeBridge) {
		return {
			state: 'unavailable',
			drivers: [],
			reason: 'ASIOドライバを読み込むネイティブ部品がまだありません（現在の入力はWindows標準のWASAPI経由です）',
		};
	}
	const drivers = sanitizeAsioDrivers(env.drivers);
	if (drivers.length === 0) {
		return {state: 'unavailable', drivers, reason: 'ASIOドライバが見つかりませんでした（対応機器のドライバが未インストールの可能性があります）'};
	}
	return {state: 'available', drivers, reason: null};
}
