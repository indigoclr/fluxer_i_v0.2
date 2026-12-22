// SPDX-License-Identifier: AGPL-3.0-or-later
// add41 (16差し戻しA/D): pure rules executed by add41 tests and wired
// into StudioPanel / debugLogger. No DOM, no storage here.

// A: plugin popup closes ONLY when the press (pointerdown) lands on the
// backdrop itself. A press inside followed by release outside fires a
// click on the common ancestor (the backdrop), so click-based closing
// closed on drag-release (io NG). Pointerdown target identity is the
// whole rule: inside press => target is a descendant, never the backdrop.
export function shouldClosePluginPopupOnPointerDown(targetIsBackdrop) {
	return targetIsBackdrop === true;
}

// Real pointer sequence model: events are {type, target:'backdrop'|'inside'}.
// Returns true when the popup is still open after the sequence.
export function pluginPopupStaysOpenAfter(events) {
	let open = true;
	for (const event of events) {
		if (!open) break;
		if (event.type === 'pointerdown' && shouldClosePluginPopupOnPointerDown(event.target === 'backdrop')) {
			open = false;
		}
		// pointerup / click never close: drag-release outside stays open.
	}
	return open;
}

// D: "ResizeObserver loop completed with undelivered notifications" (and
// the older "...loop limit exceeded") is the browser's benign spec
// notification that observer callbacks changed layout in the same frame;
// it is delivered as a window error event but is not an exception and
// carries no broken state. Recording every occurrence as an uncaught
// error flooded the persistent log (io evidence) and hid real errors,
// so occurrences are aggregated by count, never recorded repeatedly.
export function isResizeObserverLoopMessage(message) {
	return /ResizeObserver loop/.test(String(message ?? ''));
}

const ERROR_ENTRY_PATTERN =
	/エラー|未捕捉|未処理Promise拒否|接続できません|ResizeObserver loop|\berror\b/i;

// Summarize errors from the PERSISTENT action log entries (survives
// restart), instead of only the in-memory lastError which resets on
// restart and falsely reported 記録なし while the log held errors.
export function summarizeDebugErrors(entries) {
	const list = Array.isArray(entries) ? entries.filter((e) => typeof e === 'string') : [];
	const errors = list.filter((entry) => ERROR_ENTRY_PATTERN.test(entry));
	const resizeObserverLoopCount = errors.filter((entry) => isResizeObserverLoopMessage(entry)).length;
	const nonResize = errors.filter((entry) => !isResizeObserverLoopMessage(entry));
	return {
		total: errors.length,
		latest: errors.length > 0 ? errors[errors.length - 1] : null,
		latestNonResizeObserver: nonResize.length > 0 ? nonResize[nonResize.length - 1] : null,
		resizeObserverLoopCount,
	};
}
