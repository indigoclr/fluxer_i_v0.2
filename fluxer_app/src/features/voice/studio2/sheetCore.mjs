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
