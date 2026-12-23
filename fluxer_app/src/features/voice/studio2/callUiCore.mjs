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

// --- ASIO signal state (add45, io build38前実機「ASIO選んでも何が
// 起こってるかわからない・音が乗るときと乗らないときがある」) --------
// The selector alone cannot distinguish: still opening, opened but the
// driver never calls bufferSwitch (no frames), frames arriving but the
// captured first two channels silent (wrong channels routed), frames
// with real signal, a stalled session, or an error. This classifier is
// the single vocabulary the strip status line and the debug log share,
// fed only by measured counters (IPC frames, recent peak, native
// bufferSwitch/dropped stats, jitter resyncs) — never by selection.
// Instability is reported as measured facts (stall episodes, native
// dropped frames, renderer resync drops), not as a guessed cause.
export const ASIO_SIGNAL_THRESHOLD_DBFS = -60;
export const ASIO_STALL_MS = 2000;

export function classifyAsioSignal(input) {
	const phase = input?.phase ?? 'idle';
	const frames = Number.isFinite(input?.framesReceived) ? input.framesReceived : 0;
	const ageMs = Number.isFinite(input?.lastFrameAgeMs) ? input.lastFrameAgeMs : null;
	const peak = Number.isFinite(input?.recentPeakDbfs) ? input.recentPeakDbfs : -Infinity;
	const dropped = Number.isFinite(input?.nativeDroppedFrames) ? input.nativeDroppedFrames : 0;
	const resyncs = Number.isFinite(input?.resyncCount) ? input.resyncCount : 0;
	const stalls = Number.isFinite(input?.stallCount) ? input.stallCount : 0;
	const unstable = dropped > 0 || resyncs > 0 || stalls > 0;
	const instability = [];
	if (stalls > 0) instability.push(`フレーム停止${stalls}回`);
	if (dropped > 0) instability.push(`ドライバ側破棄${dropped}フレーム`);
	if (resyncs > 0) instability.push(`遅延再同期${resyncs}回`);
	if (phase === 'error') {
		return {state: 'error', label: 'エラー', unstable, instability, detail: input?.error ?? '不明なエラー'};
	}
	if (phase === 'connecting') {
		return {state: 'connecting', label: '接続中…', unstable, instability, detail: 'ドライバを開いています'};
	}
	if (phase === 'waiting') {
		return {state: 'waiting', label: '待機中', unstable, instability, detail: 'ミキサー起動後に接続します'};
	}
	if (phase !== 'connected') {
		return {state: 'idle', label: '未接続', unstable, instability, detail: 'ASIOセッションがありません'};
	}
	if (frames === 0) {
		const waited = Number.isFinite(input?.connectedForMs) ? input.connectedForMs : 0;
		if (waited >= ASIO_STALL_MS) {
			return {
				state: 'no-frames',
				label: 'フレーム未着',
				unstable: true,
				instability,
				detail: '接続済みだがドライバから音声フレームが届いていません（OBS・DAW等の他アプリ占有・機器側設定を確認）',
			};
		}
		return {state: 'connecting', label: '接続済み・フレーム待ち', unstable, instability, detail: '最初のフレームを待っています'};
	}
	if (ageMs !== null && ageMs >= ASIO_STALL_MS) {
		return {
			state: 'stalled',
			label: 'フレーム停止',
			unstable: true,
			instability,
			detail: `最後のフレームから${(ageMs / 1000).toFixed(1)}秒経過（OBS・DAW等の競合・機器切断の可能性。再接続で復旧を試せます）`,
		};
	}
	if (peak >= ASIO_SIGNAL_THRESHOLD_DBFS) {
		return {
			state: unstable ? 'signal-unstable' : 'signal',
			label: unstable ? '音あり（不安定）' : '音あり',
			unstable,
			instability,
			detail: `ピーク${peak.toFixed(1)}dBFS`,
		};
	}
	return {
		state: unstable ? 'silent-unstable' : 'silent',
		label: unstable ? '無音（不安定）' : '無音',
		unstable,
		instability,
		detail: 'フレームは届いていますが捕捉チャンネルが無音です（機器側のルーティング・入力先を確認）',
	};
}

// One-line measured summary shared by the strip tooltip and debug log:
// driver, captured channels (first two, named), native rate -> 48kHz,
// buffer size, frame/native counters and the classified state.
export function formatAsioStatus(status) {
	if (!status || status.phase === 'idle') return 'ASIO: 未接続';
	const signal = status.signal ?? classifyAsioSignal(status);
	const parts = [`ASIO ${signal.label}`];
	if (status.driverName) parts.push(`driver=${status.driverName}`);
	const channels = Array.isArray(status.inputChannelNames) ? status.inputChannelNames.filter(Boolean) : [];
	if (channels.length > 0) parts.push(`ch=${channels.join(', ')}（先頭2ch捕捉）`);
	else if (Number.isFinite(status.inputChannels)) parts.push(`入力${status.inputChannels}ch中先頭2ch捕捉`);
	if (Number.isFinite(status.nativeSampleRate) && status.nativeSampleRate > 0) {
		parts.push(
			status.nativeSampleRate === 48000
				? '48000Hz'
				: `${status.nativeSampleRate}Hz→48000Hz変換`,
		);
	}
	if (Number.isFinite(status.bufferSize) && status.bufferSize > 0) parts.push(`buffer=${status.bufferSize}`);
	if (Number.isFinite(status.framesReceived)) parts.push(`frames=${status.framesReceived}`);
	if (Number.isFinite(status.nativeBufferSwitchCount)) {
		parts.push(`bufferSwitch=${status.nativeBufferSwitchCount}`);
	}
	if (signal.instability?.length > 0) parts.push(signal.instability.join('・'));
	if (signal.detail) parts.push(signal.detail);
	return parts.join(' / ');
}

// ASIO driver contention (add45追補, OBS起動競合切り分け): ASIO
// drivers are exclusive per device. OBS (obs-asio), a DAW or TotalMix
// holding the same driver — or holding it at a different sample rate /
// buffer size — makes init/createBuffers/start fail, or frames stop
// when the other app starts. These stages are named as a contention
// *possibility* with the separation procedure; the culprit app is
// never asserted from the error alone.
const ASIO_CONTENTION_STAGES = ['stage=init', 'stage=create-buffers', 'stage=start', 'stage=driver-start-timeout'];

export function asioContentionGuidance(text) {
	const value = typeof text === 'string' ? text : '';
	if (!ASIO_CONTENTION_STAGES.some((stage) => value.includes(stage))) return null;
	return '同じASIOドライバをOBS・DAW等の他アプリが占有している可能性があります（ASIOは排他）。他アプリ側のASIO入力を止めるか閉じ、サンプルレート／バッファサイズを揃えてから再接続してください';
}

export const ASIO_STALL_CONTENTION_HINT =
	'OBS・DAW等が同じASIOドライバを開いた競合、機器切断、レート変更の可能性があります。他アプリ側を止めて再接続で切り分けてください';
