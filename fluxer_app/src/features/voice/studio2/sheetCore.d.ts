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
export const FADER_TAPER: ReadonlyArray<readonly [number, number]>;
export function faderDbToFraction(db: number): number;
export function faderFractionToDb(fraction: number): number;
export function snapFaderDb(db: number): number;
export function formatFaderDb(db: number): string;
export function faderDragDb(args: {startDb: number; deltaPx: number; heightPx: number; fine: boolean}): number;
export function formatPan(pan: number): string;
export function parsePanInput(text: string): number | null;
export function snapKnobValue(value: number, snapPoints: Array<number>, threshold: number): number;
export function knobDragValue(args: {startValue: number; deltaPx: number; fullScalePx: number; min: number; max: number; fine: boolean}): number;
export interface EscapeStack {
	push(id: string, close: () => void): () => void;
	handleEscape(): boolean;
	readonly size: number;
}
export function createEscapeStack(): EscapeStack;
export function menuScrollCloses(target: unknown, menuRoot: {contains(node: unknown): boolean} | null): boolean;
export function parseInsertDragData(text: string, slotCount: number): {from: number; copy: boolean} | null;
export function remapInsertParams(params: Record<string, number>, trackId: string, order: Array<number>): Record<string, number>;
export function clearInsertParams(params: Record<string, number>, trackId: string, slotIndex: number): Record<string, number>;
export function updateClipLatch(latched: boolean, peakDb: number): boolean;
export function meterDbToFraction(db: number): number;
export function dedupeAudioDevices<T extends {kind: string; deviceId?: string}>(devices: Array<T>): Array<T>;
export function splitLayoutHeights(ratio: unknown, viewportHeight: number, titlebarHeight?: number): {appHeight: number; mixerHeight: number};
export interface SharedStore<T> {
	get(): T;
	set(next: T): void;
	subscribe(listener: () => void): () => void;
}
export function createSharedStore<T>(initial: T, onChange?: (next: T) => void): SharedStore<T>;
export function fixedMonoSourceForDeviceId(deviceId: string | null | undefined): string;
export function deviceIdForFixedMonoSource(source: string | null | undefined): string | null;
