export const SHEET_RATIO_DEFAULT: 0.7;
export const SHEET_RATIO_MIN: 0.25;
export const SHEET_RATIO_MAX: 0.97;
export function clampSheetRatio(ratio: unknown): number;
export function sheetRatioFromPointer(clientY: number, viewportHeight: number, titlebarHeight?: number): number;
export function toggleSheetRatio(ratio: unknown): number;
export function menuPlacement(
	anchor: {left: number; top: number; bottom: number; right: number},
	menu: {width: number; height: number},
	viewport: {width: number; height: number},
	titlebarHeight?: number,
): {top: number; left: number};
export const STUDIO_Z: Readonly<{
	discord: 9000;
	discordMenu: 9200;
	mixer: 9500;
	plugin: 10500;
	appPicker: 11000;
	menu: 11500;
}>;
