// SPDX-License-Identifier: AGPL-3.0-or-later

// Single debug logger for the whole studio surface. The development
// debug log section is the only display entry; this module is the only
// recording side. Actions are recorded whether the log panel is open or
// closed (spec: 閉じている間の記録も必要), persisted in localStorage
// (v1 long-term), capped, secret-masked at record time, and pushed to
// subscribers so the open panel updates without polling-only refresh.
//
// Storage goes through getProtectedLocalStorage(): PROD builds delete
// the window localStorage property (ProtectedWebStorage), so direct
// access silently recorded nothing in the shipped build (build32 NG).

import {getProtectedLocalStorage} from '@app/features/platform/state/ProtectedWebStorage';
import {isResizeObserverLoopMessage, summarizeDebugErrors, type DebugErrorSummary} from './add41Core.mjs';

function debugStorage(): Storage {
	const storage = getProtectedLocalStorage();
	if (!storage) throw new Error('設定ストレージを利用できません');
	return storage;
}

export const DEBUG_LOG_STORAGE_KEY = 'studio2-debug-log-v1';
export const MAX_DEBUG_LOG_ENTRIES = 500;

const SECRET_PATTERNS: Array<RegExp> = [
	/(token|password|passwd|secret|authorization|api[_-]?key)\s*[:=]\s*\S+/gi,
	/Bearer\s+\S+/g,
	/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}\b/g,
];

export function maskSecrets(text: string): string {
	let masked = text;
	for (const pattern of SECRET_PATTERNS) {
		masked = masked.replace(pattern, (match) => {
			const separator = match.search(/[:=]/);
			return separator >= 0 ? `${match.slice(0, separator + 1)} [秘密のため遮断]` : '[秘密のため遮断]';
		});
	}
	return masked;
}

type DebugLogListener = () => void;
const listeners = new Set<DebugLogListener>();
let lastError: string | null = null;
// ResizeObserver loop notifications aggregated per session (add41 D):
// counted, never appended repeatedly as uncaught errors.
let resizeObserverLoopSessionCount = 0;
let resizeObserverLoopRecorded = false;

export function getLastDebugError(): string | null {
	// Persistent log is the truth across restarts: in-memory lastError
	// alone reset on restart and falsely reported 記録なし (add41 D).
	return lastError ?? summarizeDebugErrors(loadDebugActionLog()).latest;
}

export function getDebugErrorSummary(): DebugErrorSummary & {resizeObserverLoopSessionCount: number} {
	const summary = summarizeDebugErrors(loadDebugActionLog());
	return {
		...summary,
		resizeObserverLoopCount: summary.resizeObserverLoopCount + Math.max(0, resizeObserverLoopSessionCount - (resizeObserverLoopRecorded ? 1 : 0)),
		resizeObserverLoopSessionCount,
	};
}

export function loadDebugActionLog(): Array<string> {
	try {
		const raw = debugStorage().getItem(DEBUG_LOG_STORAGE_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
	} catch {
		return [];
	}
}

function notify(): void {
	for (const listener of listeners) {
		try {
			listener();
		} catch {
			/* a broken subscriber must not break recording */
		}
	}
}

/** Record one user/system action. Never throws into the caller. */
export function recordDebugAction(action: string): void {
	try {
		const entry = maskSecrets(`${new Date().toISOString()} ${action}`);
		const next = [...loadDebugActionLog(), entry].slice(-MAX_DEBUG_LOG_ENTRIES);
		debugStorage().setItem(DEBUG_LOG_STORAGE_KEY, JSON.stringify(next));
	} catch {
		/* storage full/unavailable: recording must not break the action */
	}
	notify();
}

export function recordDebugError(action: string, error: unknown): void {
	const message = error instanceof Error ? error.message : String(error);
	if (isResizeObserverLoopMessage(message)) {
		// Benign browser spec notification (layout changed inside an
		// observer callback in the same frame), not an exception.
		// Aggregate by count; record once per session, never flood.
		resizeObserverLoopSessionCount++;
		lastError = maskSecrets(
			`ResizeObserver loop集約 ${resizeObserverLoopSessionCount}件（無害なブラウザ通知・未捕捉エラーではない）`,
		);
		if (!resizeObserverLoopRecorded) {
			resizeObserverLoopRecorded = true;
			recordDebugAction(`エラー ${lastError}`);
		} else {
			notify();
		}
		return;
	}
	lastError = maskSecrets(`${action}: ${message}`);
	recordDebugAction(`エラー ${lastError}`);
}

export function clearDebugActionLog(): void {
	try {
		debugStorage().removeItem(DEBUG_LOG_STORAGE_KEY);
	} catch {}
	lastError = null;
	resizeObserverLoopSessionCount = 0;
	resizeObserverLoopRecorded = false;
	notify();
}

export function subscribeDebugLog(listener: DebugLogListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

let recorderInstalled = false;
/**
 * Install the always-on recording side exactly once: uncaught errors,
 * unhandled rejections and login/session start are captured even while
 * the debug panel is closed.
 */
export function installDebugActionRecorder(): void {
	if (recorderInstalled || typeof window === 'undefined') return;
	recorderInstalled = true;
	window.addEventListener('error', (event) => {
		recordDebugError('未捕捉エラー', event.message || 'unknown');
	});
	window.addEventListener('unhandledrejection', (event) => {
		recordDebugError('未処理Promise拒否', event.reason);
	});
	recordDebugAction('セッション開始（ログイン後の行動ログ記録開始）');
}
