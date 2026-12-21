// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useCallback, useEffect, useState} from 'react';

// Development debug log: the single entry point for all debug output. Other
// debug UIs must not be added elsewhere; collect everything here instead.
// Secrets are masked before display and before copying. The log area has a
// fixed height so opening/refreshing it never shifts the settings layout.

const STUDIO_PROFILE_STORAGE_KEY = 'studio2-profile-v1';
const DEBUG_LOG_STORAGE_KEY = 'studio2-debug-log-v1';
const MAX_LOG_ENTRIES = 500;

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

function loadActionLog(): Array<string> {
	try {
		const raw = window.localStorage.getItem(DEBUG_LOG_STORAGE_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
	} catch {
		return [];
	}
}

interface ProfileSummary {
	tracks?: Array<{
		name?: string;
		inputSource?: string;
		outputDest?: string;
		faderDb?: number;
		muted?: boolean;
		inserts?: Array<{plugin?: string; bypassed?: boolean}>;
	}>;
	discord?: {botDisplayName?: string; serverDisplayName?: string; dmSameServerOnly?: boolean};
}

function buildReport(): string {
	let profile: ProfileSummary = {};
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		if (raw) profile = JSON.parse(raw) as ProfileSummary;
	} catch {
		profile = {};
	}
	const lines: Array<string> = [];
	lines.push(`生成時刻: ${new Date().toISOString()}`);
	lines.push('レベル: 入力 -∞ / Master -∞ / 送信 -∞ / 受信 -∞ / 画面共有音声 -∞（エンジン未接続時は無音表示）');
	lines.push('接続状態: 未接続');
	lines.push('エラー: なし');
	lines.push('PTT: 右Ctrl（ControlRight）初期割当');
	for (const track of profile.tracks ?? []) {
		const inserts = (track.inserts ?? [])
			.map((slot) => `${slot.plugin ?? 'なし'}${slot.bypassed ? '(バイパス)' : ''}`)
			.join(' > ');
		lines.push(
			`トラック ${track.name ?? '?'}: 入力=${track.inputSource ?? '?'} 出力=${track.outputDest ?? '?'} ` +
				`フェーダー=${track.faderDb ?? 0}dB ミュート=${track.muted ? 'ON' : 'OFF'} インサート=[${inserts}]`,
		);
	}
	if (profile.discord) {
		lines.push(
			`Discord: ボット表示名=${profile.discord.botDisplayName || '(未設定)'} ` +
				`サーバー表示名=${profile.discord.serverDisplayName || '(未設定)'} ` +
				`DM同一サーバー=${profile.discord.dmSameServerOnly ? 'ON' : 'OFF'} 送信=Master OUT のみ`,
		);
	}
	lines.push('--- ログイン後の行動ログ ---');
	const actionLog = loadActionLog();
	lines.push(actionLog.length > 0 ? actionLog.slice(-MAX_LOG_ENTRIES).join('\n') : '(記録なし)');
	return maskSecrets(lines.join('\n'));
}

export const DebugLogSection: React.FC = () => {
	const [report, setReport] = useState<string>('');
	const [copyStatus, setCopyStatus] = useState<string>('');
	const [paused, setPaused] = useState(false);
	const refresh = useCallback(() => {
		setReport(buildReport());
	}, []);
	useEffect(() => {
		refresh();
		if (paused) return;
		const timer = window.setInterval(refresh, 1000);
		return () => window.clearInterval(timer);
	}, [refresh, paused]);
	const clearSavedLog = useCallback(() => {
		try {
			window.localStorage.removeItem(DEBUG_LOG_STORAGE_KEY);
		} catch {}
		refresh();
	}, [refresh]);
	const copyAll = useCallback(async () => {
		const text = maskSecrets(report || buildReport());
		try {
			await navigator.clipboard.writeText(text);
			setCopyStatus('全てコピーしました（秘密情報は遮断済み）');
		} catch {
			setCopyStatus('コピーに失敗しました。下のログを選択して手動でコピーしてください。');
		}
	}, [report]);
	return (
		<div data-flx="voice.studio2.debug-log">
			<div
				style={{height: 36, minHeight: 36, display: 'flex', gap: 8, alignItems: 'center', overflow: 'hidden'}}
				data-flx="voice.studio2.debug-log.toolbar"
			>
				<button type="button" style={{minHeight: 36, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'}} onClick={refresh} data-flx="voice.studio2.debug-log.refresh">
					更新
				</button>
				<button type="button" style={{minHeight: 36, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'}} onClick={() => void copyAll()} data-flx="voice.studio2.debug-log.copy-all">
					全てコピー
				</button>
				<button type="button" style={{minHeight: 36, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'}} onClick={() => setPaused((v) => !v)} data-flx="voice.studio2.debug-log.freeze">
					{paused ? '更新を再開' : '更新を一時停止'}
				</button>
				<button type="button" style={{minHeight: 36, padding: '7px 12px', borderRadius: 8, border: '1px solid var(--background-modifier-accent)', background: 'var(--background-secondary)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer'}} onClick={clearSavedLog} data-flx="voice.studio2.debug-log.clear-log">
					保存ログ削除
				</button>
				<span role="status" style={{color: '#9c9c9c', fontSize: 12}}>{paused ? '一時停止中（表示時刻の値）' : '1秒更新中'} / トークン等の秘密情報は表示・コピーとも遮断します</span>
			</div>
			<div
				style={{height: 20, minHeight: 20, overflow: 'hidden', color: '#9c9c9c', fontSize: 12}}
				aria-live="polite"
				data-flx="voice.studio2.debug-log.copy-status"
			>
				{copyStatus}
			</div>
			<pre
				style={{
					height: 260,
					minHeight: 260,
					maxHeight: 260,
					overflow: 'auto',
					margin: 0,
					padding: 10,
					boxSizing: 'border-box',
					background: '#1b1b1d',
					color: '#d9d9d9',
					borderRadius: 8,
					fontSize: 12,
					lineHeight: 1.5,
					whiteSpace: 'pre-wrap',
					wordBreak: 'break-all',
				}}
				data-flx="voice.studio2.debug-log.body"
			>
				{report}
			</pre>
		</div>
	);
};

export default DebugLogSection;


// Popup form (CHECKLIST/reference: 音声デバッグ popup, same single entry).
export const DebugLogPopup: React.FC<{onClose: () => void}> = ({onClose}) => {
	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			if (e.key === 'Escape') onClose();
		};
		window.addEventListener('keydown', key);
		return () => window.removeEventListener('keydown', key);
	}, [onClose]);
	return (
		<div role="dialog" aria-label="開発用デバッグログ" style={{position: 'fixed', inset: 0, zIndex: 900, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center'}} onClick={onClose} data-flx="voice.studio2.debug-log.popup">
			<div style={{width: 'min(94vw, 860px)', maxHeight: '90vh', overflowY: 'auto', background: 'var(--background-primary, #121214)', color: 'var(--text-primary)', borderRadius: 8, padding: 16, boxSizing: 'border-box'}} onClick={(e) => e.stopPropagation()}>
				<div style={{display: 'flex', alignItems: 'center', height: 32}}>
					<strong style={{flex: 1}}>開発用デバッグログ</strong>
					<button type="button" aria-label="開発用デバッグログを閉じる" title="閉じる (Esc)" onClick={onClose} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}}>✕</button>
				</div>
				<DebugLogSection data-flx="voice.studio2.debug-log.popup.section" />
			</div>
		</div>
	);
};
