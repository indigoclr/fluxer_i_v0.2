export function shouldClosePluginPopupOnPointerDown(targetIsBackdrop: boolean): boolean;
export function pluginPopupStaysOpenAfter(
	events: Array<{type: string; target: 'backdrop' | 'inside'}>,
): boolean;
export function isResizeObserverLoopMessage(message: unknown): boolean;
export interface DebugErrorSummary {
	total: number;
	latest: string | null;
	latestNonResizeObserver: string | null;
	resizeObserverLoopCount: number;
}
export function summarizeDebugErrors(entries: Array<string>): DebugErrorSummary;
