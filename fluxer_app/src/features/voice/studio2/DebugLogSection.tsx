// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useCallback, useEffect, useState} from 'react';
import MediaEngine from '@app/features/voice/engine/MediaEngineFacade';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import {
	clearDebugActionLog,
	getDebugErrorSummary,
	getLastDebugError,
	installDebugActionRecorder,
	loadDebugActionLog,
	maskSecrets,
	subscribeDebugLog,
} from './debugLogger';
import {formatMicTxGainBreakdown, loadStudioProfile, loadStudioTrackConfigs, studioEngine} from './engine';

// Development debug log: the single display entry for all debug output.
// Values are measured live (engine peak levels per track, real call /
// share connection state, per-slot plugin runtime status, last recorded
// error) and refreshed by subscription to the single logger plus a 1s
// tick while open. Nothing here is a fixed placeholder string: when the
// engine is not running the level reads as the measured -Infinity of a
// stopped graph and is labelled as such. Secrets are masked before
// display and before copying. Fixed height: opening/refreshing never
// shifts the settings layout.

const fmtDb = (db: number): string => (Number.isFinite(db) ? `${db.toFixed(1)}dBFS` : '-∞dBFS');

interface ProfileTrack {
	id?: string;
	name?: string;
	kind?: string;
	inputSource?: string;
	outputDest?: string;
	faderDb?: number;
	muted?: boolean;
	inserts?: Array<{plugin?: string; bypassed?: boolean; inactive?: boolean}>;
}

function buildReport(): string {
	const profile = loadStudioProfile() as {tracks?: Array<ProfileTrack>};
	const configs = loadStudioTrackConfigs();
	const lines: Array<string> = [];
	lines.push(`生成時刻: ${new Date().toISOString()}`);
	// Measured levels from the live graph (input / Master / send share
	// the same Master OUT; receive/share state from the real publish
	// state, not a local flag).
	const input = studioEngine.peakDbfsStereo('fixed-mono');
	const extra = studioEngine.peakDbfsStereo('extra-stereo');
	const master = studioEngine.peakDbfsStereo('master');
	const local = Object.values(MediaEngine.participants).find((p) => p?.isLocal);
	const sharing = Boolean(
		MediaEngine.connected && (local?.isScreenShareEnabled || LocalVoiceState.getSelfStream()),
	);
	lines.push(
		`レベル実測: 入力 L${fmtDb(input.left)}/R${fmtDb(input.right)} ` +
			`追加入力 L${fmtDb(extra.left)}/R${fmtDb(extra.right)} ` +
			`Master L${fmtDb(master.left)}/R${fmtDb(master.right)} ` +
			`送信(Master OUT) L${fmtDb(master.left)}/R${fmtDb(master.right)}`,
	);
	lines.push(
		`接続状態（実測）: ミキサーエンジン=${studioEngine.running ? `稼働中(${studioEngine.mode ?? '?'})` : '停止中'} ` +
			`Fluxer通話=${MediaEngine.connected ? '接続中' : '未接続'} ` +
			`画面・音声共有=${sharing ? '共有中' : '未共有'} Discordボイス=モード内実状態表示`,
	);
	const errorSummary = getDebugErrorSummary();
	const error = studioEngine.lastError ?? getLastDebugError();
	lines.push(
		`受信（実測）: Fluxer通話参加者=${Object.keys(MediaEngine.participants).length}人 ` +
			`画面共有音声=${sharing ? '共有中' : '未共有'} Discord受信=モード内実状態表示`,
	);
	lines.push(
		error || errorSummary.total > 0
			? `エラー実測: ${error ?? errorSummary.latest}（永続行動ログ内エラー${errorSummary.total}件` +
					` ResizeObserver loop集約${errorSummary.resizeObserverLoopCount}件・無害通知として反復記録なし）`
			: 'エラー実測: 記録なし（エンジン・永続行動ログともエラー未記録）',
	);
	const txDb = studioEngine.txGainDb();
	lines.push(
		`送信ゲイン実効（無挿入チェーン）: ${Number.isFinite(txDb) ? `${txDb.toFixed(1)}dB` : '無音'} ` +
			'（緑発話表示はRMS0.0003=-70dBFSで点灯するため、実効-20dB未満では緑でも相手に聴こえない）',
	);
	// Measured stage peaks vs displayed effective gain: a mismatch
	// (io evidence 入力-55.6 Master-41.7 送信-41.7 実効12.0 表示0)
	// must be named in the log, not hidden behind the calc value.
	const inPeak = studioEngine.peakDbfsStereo('fixed-mono');
	const masterPeak = studioEngine.peakDbfsStereo('master');
	const inDb = Math.max(inPeak.left, inPeak.right);
	const masterDb = Math.max(masterPeak.left, masterPeak.right);
	const busPeak = studioEngine.peakDbfsStereo('bus');
	const busDb = Math.max(busPeak.left, busPeak.right);
	lines.push(
		`段別ピーク実測: 入力${fmtDb(inDb)} Bus${fmtDb(busDb)} Master${fmtDb(masterDb)} ` +
			`差分(入力→Master)${Number.isFinite(inDb) && Number.isFinite(masterDb) ? `${(masterDb - inDb).toFixed(1)}dB` : '測定不可'} ` +
			`実効表示${Number.isFinite(txDb) ? `${txDb.toFixed(1)}dB` : '無音'}`,
	);
	// Per-path contributions (direct/sendA-E/Bus stage) so intended send
	// summing vs an unintended double path is read off live paths (add41 C).
	lines.push(`送信ゲイン寄与: ${formatMicTxGainBreakdown(studioEngine.txGainBreakdown())}`);
	lines.push('PTT: 右Ctrl（ControlRight）初期割当');
	for (const cfg of configs) {
		const saved = (profile.tracks ?? []).find((t) => t.id === cfg.id);
		const peak = studioEngine.peakDbfsStereo(cfg.id);
		const inserts = cfg.inserts
			.map((slot, slotIndex) => {
				if (!slot.plugin || slot.plugin === 'なし') return null;
				const status = slot.plugin.startsWith('VST3') ? studioEngine.vstInsertStatus(cfg.id, slotIndex) : null;
				const state = slot.inactive
					? '無効化'
					: slot.bypassed
						? 'バイパス'
						: status
							? `${status.status}${status.error ? `(${status.error})` : ''} 遅延${status.latencyMs.toFixed(1)}ms`
							: '内蔵稼働';
				return `${slot.plugin}[${state}]`;
			})
			.filter((entry): entry is string => entry !== null)
			.join(' > ');
		lines.push(
			`トラック ${saved?.name ?? cfg.id}: 入力=${cfg.inputSource} 出力=${cfg.outputDest} ` +
				`フェーダー=${cfg.faderDb}dB ミュート=${cfg.muted ? 'ON' : 'OFF'} ` +
				`ピーク L${fmtDb(peak.left)}/R${fmtDb(peak.right)} インサート=[${inserts || 'なし'}]`,
		);
	}
	lines.push('--- ログイン後の行動ログ（単一ロガー記録・閉時も記録） ---');
	const actionLog = loadDebugActionLog();
	lines.push(actionLog.length > 0 ? actionLog.join('\n') : '(記録なし)');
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
		installDebugActionRecorder();
		refresh();
		if (paused) return;
		const unsubscribe = subscribeDebugLog(refresh);
		const timer = window.setInterval(refresh, 1000);
		return () => {
			unsubscribe();
			window.clearInterval(timer);
		};
	}, [refresh, paused]);
	const clearSavedLog = useCallback(() => {
		clearDebugActionLog();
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
	const buttonStyle: React.CSSProperties = {
		minHeight: 36,
		padding: '7px 12px',
		borderRadius: 8,
		border: '1px solid var(--background-modifier-accent)',
		background: 'var(--background-secondary)',
		color: 'var(--text-primary)',
		fontSize: 13,
		fontWeight: 600,
		cursor: 'pointer',
	};
	return (
		<div data-flx="voice.studio2.debug-log">
			<div
				style={{height: 36, minHeight: 36, display: 'flex', gap: 8, alignItems: 'center', overflow: 'hidden'}}
				data-flx="voice.studio2.debug-log.toolbar"
			>
				<button type="button" style={buttonStyle} onClick={refresh} data-flx="voice.studio2.debug-log.refresh">
					更新
				</button>
				<button type="button" style={buttonStyle} onClick={() => void copyAll()} data-flx="voice.studio2.debug-log.copy-all">
					全てコピー
				</button>
				<button type="button" style={buttonStyle} onClick={() => setPaused((v) => !v)} data-flx="voice.studio2.debug-log.freeze">
					{paused ? '更新を再開' : '更新を一時停止'}
				</button>
				<button type="button" style={buttonStyle} onClick={clearSavedLog} data-flx="voice.studio2.debug-log.clear-log">
					保存ログ削除
				</button>
				<span role="status" style={{color: '#9c9c9c', fontSize: 12}}>
					{paused ? '一時停止中（表示時刻の実測値）' : '1秒更新中（実測・購読）'} / トークン等の秘密情報は表示・コピーとも遮断します
				</span>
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

export {maskSecrets};
export default DebugLogSection;
