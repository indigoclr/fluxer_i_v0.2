// studio2 sheet core — pure logic for the mixer bottom sheet ratio,
// portalled menu placement, and the studio layer scale.
// Real-device NG (build #29): the drag handle was decorative (no handler,
// no height state, fixed 70dvh cap) so the screen ratio could not change,
// and studio overlays sat at z 900-2100 far below the app layer scale
// (modal 10000 / popout 15000 / overlay 40000 / contextmenu 44000 /
// tooltip 45000 / toast 50000 / titlebar 100000), so app layers could
// cover studio surfaces and intercept clicks.

export const SHEET_RATIO_DEFAULT = 0.7;
export const SHEET_RATIO_MIN = 0.25;
export const SHEET_RATIO_MAX = 0.97;

export function clampSheetRatio(ratio) {
	if (!Number.isFinite(ratio)) return SHEET_RATIO_DEFAULT;
	return Math.min(SHEET_RATIO_MAX, Math.max(SHEET_RATIO_MIN, ratio));
}

// Pointer Y (client coordinates) -> sheet height ratio of the viewport.
// The sheet top never goes under the native titlebar, and the sheet
// never collapses below the minimum ratio.
export function sheetRatioFromPointer(clientY, viewportHeight, titlebarHeight = 32) {
	if (!Number.isFinite(clientY) || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
		return SHEET_RATIO_DEFAULT;
	}
	const maxByTitlebar = Math.max(SHEET_RATIO_MIN, (viewportHeight - titlebarHeight) / viewportHeight);
	const raw = (viewportHeight - clientY) / viewportHeight;
	return Math.min(maxByTitlebar, clampSheetRatio(raw));
}

export function toggleSheetRatio(ratio) {
	return clampSheetRatio(ratio) > 0.85 ? SHEET_RATIO_DEFAULT : SHEET_RATIO_MAX;
}

// Fixed-position placement for a portalled menu anchored to a button rect.
// Opens below the anchor, flips above when it would overflow the bottom,
// shifts left at the right edge, and never hides under the titlebar.
// This replaces absolute menus inside overflow ancestors, which were
// clipped and unclickable for lower slots.
export function menuPlacement(anchor, menu, viewport, titlebarHeight = 32) {
	const gap = 2;
	const margin = 4;
	let top = anchor.bottom + gap;
	if (top + menu.height > viewport.height - margin) {
		top = anchor.top - gap - menu.height;
	}
	top = Math.max(titlebarHeight + margin, Math.min(top, viewport.height - margin - menu.height));
	let left = anchor.left;
	if (left + menu.width > viewport.width - margin) {
		left = viewport.width - margin - menu.width;
	}
	left = Math.max(margin, left);
	return {top, left};
}

// Studio layer scale, aligned with the app layer scale in globals.css
// (--z-index-modal: 10000, --z-index-popout: 15000, --z-index-overlay:
// 40000, --z-index-titlebar: 100000). Discord mode and the mixer sit
// below the settings modal so settings opens above them; plugin editor,
// app-audio picker and menus sit above the modal because they are opened
// from inside the mixer/settings and must receive clicks there.
export const STUDIO_Z = Object.freeze({
	discord: 9000,
	discordMenu: 9200,
	mixer: 9500,
	plugin: 10500,
	appPicker: 11000,
	menu: 11500,
});

// ---- 全部修正B pure logic (reference-parity-audit-f466233) ----
// Fader taper: reference piecewise-linear dB->fraction (0dB at 75%).
export const FADER_TAPER = Object.freeze([
	[-60, 0.06], [-40, 0.18], [-30, 0.28], [-20, 0.42], [-15, 0.52],
	[-10, 0.62], [-5, 0.69], [0, 0.75], [6, 0.88], [12, 1],
].map((point) => Object.freeze(point)));

export function faderDbToFraction(db) {
	if (!Number.isFinite(db)) return FADER_TAPER[0][1];
	if (db <= FADER_TAPER[0][0]) return FADER_TAPER[0][1];
	for (let i = 1; i < FADER_TAPER.length; i += 1) {
		const [db1, f1] = FADER_TAPER[i];
		if (db <= db1) {
			const [db0, f0] = FADER_TAPER[i - 1];
			return f0 + ((db - db0) / (db1 - db0)) * (f1 - f0);
		}
	}
	return 1;
}

export function faderFractionToDb(fraction) {
	if (!Number.isFinite(fraction) || fraction <= FADER_TAPER[0][1]) return -60;
	for (let i = 1; i < FADER_TAPER.length; i += 1) {
		const [db1, f1] = FADER_TAPER[i];
		if (fraction <= f1) {
			const [db0, f0] = FADER_TAPER[i - 1];
			return db0 + ((fraction - f0) / (f1 - f0)) * (db1 - db0);
		}
	}
	return 12;
}

export function snapFaderDb(db) {
	return Math.abs(db) <= 0.25 ? 0 : db;
}

// Single 5-character fader readout formatter (tabular, sign included).
export function formatFaderDb(db) {
	if (!Number.isFinite(db) || db <= -60) return '  -∞ ';
	const sign = db > 0 ? '+' : db < 0 ? '-' : ' ';
	return sign + Math.abs(db).toFixed(1).padStart(4, ' ');
}

// Incremental drag: delta from the last pointer position, so toggling
// Shift mid-drag changes only the rate, never the value (no jump).
// deltaPx is signed screen movement (up = negative = louder).
// The returned value is the raw accumulator and must NOT be snapped
// here: snapping each increment traps fine (Shift) drags at 0 dB,
// because every small step lands inside the +-0.25 dB snap window and
// is reset to 0 before the next step can accumulate past it
// (2026-12-22 CHECKLIST撮影で実測: Shift+drag 60pxで0.0dBのまま).
// Callers snap only the emitted value via snapFaderDb.
export function faderDragDb({startDb, deltaPx, heightPx, fine}) {
	if (!Number.isFinite(heightPx) || heightPx <= 0) return startDb;
	const fraction = faderDbToFraction(startDb) - (deltaPx / heightPx) * (fine ? 0.1 : 1);
	return Math.min(12, Math.max(-60, faderFractionToDb(fraction)));
}

// Pan display L100/C/R100 for the -50..50 internal value.
export function formatPan(pan) {
	const scaled = Math.round(pan * 2);
	if (scaled === 0) return 'C';
	return scaled < 0 ? `L${-scaled}` : `R${scaled}`;
}

export function parsePanInput(text) {
	if (typeof text !== 'string') return null;
	const trimmed = text.trim().toUpperCase();
	if (trimmed === 'C' || trimmed === 'CENTER') return 0;
	const match = /^([LR])?\s*(-?\d+(?:\.\d+)?)$/.exec(trimmed);
	if (!match) return null;
	const magnitude = Number(match[2]);
	if (!Number.isFinite(magnitude)) return null;
	const scaled = match[1] === 'L' ? -Math.abs(magnitude) : match[1] === 'R' ? Math.abs(magnitude) : magnitude;
	return Math.min(50, Math.max(-50, scaled / 2));
}

export function snapKnobValue(value, snapPoints, threshold) {
	for (const point of snapPoints) {
		if (Math.abs(value - point) <= threshold) return point;
	}
	return value;
}

// Incremental knob drag (pan 140px / preamp 200px full scale).
export function knobDragValue({startValue, deltaPx, fullScalePx, min, max, fine}) {
	if (!Number.isFinite(fullScalePx) || fullScalePx <= 0) return startValue;
	const delta = (-deltaPx / fullScalePx) * (max - min) * (fine ? 0.1 : 1);
	return Math.min(max, Math.max(min, startValue + delta));
}

// Escape layer stack: only the topmost layer consumes one Escape.
export function createEscapeStack() {
	const layers = [];
	return {
		push(id, close) {
			const layer = {id, close};
			layers.push(layer);
			return () => {
				const at = layers.indexOf(layer);
				if (at >= 0) layers.splice(at, 1);
			};
		},
		handleEscape() {
			const top = layers[layers.length - 1];
			if (!top) return false;
			layers.pop();
			top.close();
			return true;
		},
		get size() {
			return layers.length;
		},
	};
}

// A scroll inside the open menu must not close it; outside scroll does.
export function menuScrollCloses(target, menuRoot) {
	if (!target || !menuRoot || typeof menuRoot.contains !== 'function') return true;
	return !menuRoot.contains(target);
}

// Insert drop payload validation (never trust dataTransfer JSON).
export function parseInsertDragData(text, slotCount) {
	if (typeof text !== 'string' || !text) return null;
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		return null;
	}
	if (!data || typeof data !== 'object') return null;
	if (!Number.isInteger(data.from) || data.from < 0 || data.from >= slotCount) return null;
	if (data.copy !== undefined && typeof data.copy !== 'boolean') return null;
	return {from: data.from, copy: data.copy === true};
}

// Plugin params live under "<track>.<slot>.<plugin>.<param>". When slots
// move/copy, params must follow the slot; overwritten/removed slots must
// not leave params behind. order[newIndex] = oldIndex (repeat = copy).
export function remapInsertParams(params, trackId, order) {
	const prefix = `${trackId}.`;
	const next = {};
	for (const [key, value] of Object.entries(params ?? {})) {
		if (!key.startsWith(prefix)) next[key] = value;
	}
	order.forEach((oldIndex, newIndex) => {
		if (!Number.isInteger(oldIndex)) return;
		const oldPrefix = `${prefix}${oldIndex}.`;
		for (const [key, value] of Object.entries(params ?? {})) {
			if (key.startsWith(oldPrefix)) {
				next[`${prefix}${newIndex}.${key.slice(oldPrefix.length)}`] = value;
			}
		}
	});
	return next;
}

export function clearInsertParams(params, trackId, slotIndex) {
	const prefix = `${trackId}.${slotIndex}.`;
	const next = {};
	for (const [key, value] of Object.entries(params ?? {})) {
		if (!key.startsWith(prefix)) next[key] = value;
	}
	return next;
}

// Clip latch: 0dBFS lights it and it stays until manually cleared.
export function updateClipLatch(latched, peakDb) {
	return latched || peakDb >= 0;
}

// Meter dB scale -60..0: fraction from the bottom (-6dB = 0.9).
export function meterDbToFraction(db) {
	if (!Number.isFinite(db)) return 0;
	return Math.min(1, Math.max(0, (db + 60) / 60));
}

// enumerateDevices returns 'default'/'communications' pseudo-devices that
// alias a real endpoint (same groupId, prefixed label), so listing them
// raw shows the same input two or three times (io build31). Drop the
// aliases when a real device of that kind exists, drop exact
// kind+deviceId repeats, but keep same-label distinct devices.
export function dedupeAudioDevices(devices) {
	const list = Array.isArray(devices) ? devices : [];
	const kindsWithReal = new Set(
		list.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications').map((d) => d.kind),
	);
	const seen = new Set();
	return list.filter((d, index) => {
		if ((d.deviceId === 'default' || d.deviceId === 'communications') && kindsWithReal.has(d.kind)) return false;
		// Empty deviceId (pre-permission enumeration) must not collapse
		// distinct devices into one entry per kind.
		const key = d.deviceId ? `${d.kind}:${d.deviceId}` : `${d.kind}:empty:${index}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

// Split layout (io build31): the mixer does not cover the app; the app
// pane and mixer pane share the viewport height. The titlebar strip
// always stays with the app pane.
export function splitLayoutHeights(ratio, viewportHeight, titlebarHeight = 32) {
	const vh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
	const mixerHeight = Math.round(Math.min(Math.max(clampSheetRatio(ratio) * vh, 0), Math.max(vh - titlebarHeight, 0)));
	return {appHeight: vh - mixerHeight, mixerHeight};
}

// Single-owner shared store: every mounted surface reads/writes the same
// value; onChange (save/apply) fires once per real change, so a second
// mount can never roll the profile back with its own stale copy.
export function createSharedStore(initial, onChange) {
	let value = initial;
	const listeners = new Set();
	return {
		get: () => value,
		set(next) {
			if (next === value) return;
			value = next;
			onChange?.(next);
			for (const listener of [...listeners]) listener();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

// Fixed-mono input device single owner (io build35): VoiceSettings
// inputDeviceId owns the device (same precedent as inputVolume); the
// mixer IN selector is a view of it. 'default'/'communications' aliases
// are the default mic; any other id is that exact audioinput device.
export function fixedMonoSourceForDeviceId(deviceId) {
	if (!deviceId || deviceId === 'default' || deviceId === 'communications') return 'マイク（モノラル）';
	return `device:audioinput:${deviceId}`;
}

export function deviceIdForFixedMonoSource(source) {
	if (source === 'マイク（モノラル）') return 'default';
	const match = /^device:audioinput:(.+)$/.exec(typeof source === 'string' ? source : '');
	if (!match) return null;
	return match[1] === 'communications' ? 'default' : match[1];
}
