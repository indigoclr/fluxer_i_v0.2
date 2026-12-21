// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useEffect, useState} from 'react';

// Studio mixer panel (audio settings). Self-contained UI: state lives in a
// single localStorage profile shared with the Discord settings tab and the
// debug log section. The audio engine (core) is wired by a separate bundle;
// this panel must not import it, so meters honestly show no signal until the
// engine feeds them. Layout occupancy is fixed: strips, meter wells and the
// status line keep their size whether or not a status message is present, so
// the settings page never shifts or loses its scroll position.

export const STUDIO_PROFILE_STORAGE_KEY = 'studio2-profile-v1';

const INSERT_OPTIONS = ['なし', 'iEQ', 'iGATE', 'iCOMP', 'iLIMIT', 'VST3'] as const;
type InsertOption = (typeof INSERT_OPTIONS)[number];

interface InsertSlot {
	plugin: InsertOption;
	bypassed: boolean;
}

interface TrackState {
	id: string;
	name: string;
	kind: 'fixed-mono' | 'extra-stereo' | 'bus' | 'master';
	inputSource: string;
	outputDest: string;
	inserts: Array<InsertSlot>;
	sendToBusDb: number;
	sendToMasterDb: number;
	pan: number; // -50 (L) .. 50 (R), 0 = center
	faderDb: number; // -60 .. +12, 0 = unity
	inputPreampPercent: number; // 0 .. 200
	outputPreampPercent: number; // 0 .. 200, after fader, before mute
	muted: boolean;
	soloed: boolean;
}

const emptyInserts = (): Array<InsertSlot> =>
	Array.from({length: 4}, () => ({plugin: 'なし' as InsertOption, bypassed: false}));

const defaultTracks = (): Array<TrackState> => [
	{
		id: 'fixed-mono',
		name: '固定入力',
		kind: 'fixed-mono',
		inputSource: 'マイク（モノラル）',
		outputDest: 'Master',
		inserts: emptyInserts(),
		sendToBusDb: -60,
		sendToMasterDb: 0,
		pan: 0,
		faderDb: 0,
		inputPreampPercent: 100,
		outputPreampPercent: 100,
		muted: false,
		soloed: false,
	},
	{
		id: 'extra-stereo',
		name: '追加入力',
		kind: 'extra-stereo',
		inputSource: 'アプリ音声（ステレオ）',
		outputDest: 'Master',
		inserts: emptyInserts(),
		sendToBusDb: -60,
		sendToMasterDb: 0,
		pan: 0,
		faderDb: 0,
		inputPreampPercent: 100,
		outputPreampPercent: 100,
		muted: false,
		soloed: false,
	},
	{
		id: 'bus',
		name: 'Bus',
		kind: 'bus',
		inputSource: 'センド受信',
		outputDest: 'Master',
		inserts: emptyInserts(),
		sendToBusDb: -60,
		sendToMasterDb: 0,
		pan: 0,
		faderDb: 0,
		inputPreampPercent: 100,
		outputPreampPercent: 100,
		muted: false,
		soloed: false,
	},
	{
		id: 'master',
		name: 'Master',
		kind: 'master',
		inputSource: 'ミックスバス',
		outputDest: 'Master OUT',
		inserts: emptyInserts(),
		sendToBusDb: -60,
		sendToMasterDb: 0,
		pan: 0,
		faderDb: 0,
		inputPreampPercent: 100,
		outputPreampPercent: 100,
		muted: false,
		soloed: false,
	},
];

const INPUT_SOURCES: Record<TrackState['kind'], Array<string>> = {
	'fixed-mono': ['マイク（モノラル）', 'ライン入力（モノラル）'],
	'extra-stereo': ['アプリ音声（ステレオ）', '入力デバイス（ステレオ）', '出力デバイス（ステレオ）'],
	bus: ['センド受信'],
	master: ['ミックスバス'],
};
const OUTPUT_DESTS: Record<TrackState['kind'], Array<string>> = {
	'fixed-mono': ['Master', 'Bus'],
	'extra-stereo': ['Master', 'Bus'],
	bus: ['Master'],
	master: ['Master OUT'],
};

function loadTracks(): Array<TrackState> {
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		if (!raw) return defaultTracks();
		const parsed = JSON.parse(raw) as {tracks?: unknown};
		if (!Array.isArray(parsed.tracks)) return defaultTracks();
		const defaults = defaultTracks();
		return defaults.map((fallback) => {
			const saved = (parsed.tracks as Array<Partial<TrackState>>).find((t) => t.id === fallback.id);
			if (!saved) return fallback;
			return {
				...fallback,
				...saved,
				id: fallback.id,
				kind: fallback.kind,
				inserts: emptyInserts().map((slot, i) => ({...slot, ...(saved.inserts?.[i] ?? {})})),
			};
		});
	} catch {
		return defaultTracks();
	}
}

function saveTracks(tracks: Array<TrackState>): void {
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		const profile = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
		profile.tracks = tracks;
		window.localStorage.setItem(STUDIO_PROFILE_STORAGE_KEY, JSON.stringify(profile));
	} catch {
		// Storage unavailable (private mode etc.): panel keeps working in-memory.
	}
}

const stripStyle: React.CSSProperties = {
	width: 152,
	minWidth: 152,
	maxWidth: 152,
	boxSizing: 'border-box',
	background: 'linear-gradient(180deg,#2b2b2e 0%,#1d1d20 100%)',
	border: '1px solid #111',
	borderRadius: 4,
	color: '#d7d7d7',
	padding: '6px 6px 8px',
	display: 'flex',
	flexDirection: 'column',
	gap: 6,
	fontSize: 11,
};
const wellStyle: React.CSSProperties = {
	background: '#141416',
	border: '1px inset #3a3a3e',
	borderRadius: 2,
	padding: '3px 4px',
	minHeight: 22,
	boxSizing: 'border-box',
};
const selectStyle: React.CSSProperties = {
	width: '100%',
	background: '#1a1a1c',
	color: '#e8e8e8',
	border: '1px solid #3a3a3e',
	borderRadius: 2,
	fontSize: 11,
	height: 20,
	boxSizing: 'border-box',
};
const labelStyle: React.CSSProperties = {color: '#9a9aa0', fontSize: 10, letterSpacing: 0.4};

function formatDb(db: number): string {
	return db <= -60 ? '-∞ dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

interface TrackStripProps {
	track: TrackState;
	fineStep: boolean;
	onChange: (next: TrackState) => void;
}

const TrackStrip: React.FC<TrackStripProps> = ({track, fineStep, onChange}) => {
	const set = (patch: Partial<TrackState>) => onChange({...track, ...patch});
	const resetOnAlt = (event: React.MouseEvent, patch: Partial<TrackState>) => {
		if (event.altKey) {
			event.preventDefault();
			set(patch);
		}
	};
	const isMaster = track.kind === 'master';
	return (
		<div style={stripStyle} data-flx={`voice.studio2.strip.${track.id}`}>
			<div
				style={{
					...wellStyle,
					textAlign: 'center',
					fontWeight: 700,
					color: isMaster ? '#ffd479' : '#f0f0f0',
					height: 24,
					overflow: 'hidden',
					whiteSpace: 'nowrap',
				}}
				data-flx={`voice.studio2.strip.${track.id}.name`}
			>
				{track.name}
			</div>

			<div data-flx={`voice.studio2.strip.${track.id}.inserts`}>
				<div style={labelStyle}>インサート</div>
				{track.inserts.map((slot, index) => (
					<div key={index} style={{display: 'flex', gap: 2, marginTop: 2}}>
						<select
							aria-label={`${track.name} インサート ${index + 1}`}
							style={{...selectStyle, flex: 1}}
							value={slot.plugin}
							onChange={(event) => {
								const inserts = track.inserts.map((s, i) =>
									i === index ? {...s, plugin: event.target.value as InsertOption} : s,
								);
								set({inserts});
							}}
							data-flx={`voice.studio2.strip.${track.id}.insert-${index}`}
						>
							{INSERT_OPTIONS.map((option) => (
								<option key={option} value={option}>
									{option}
								</option>
							))}
						</select>
						<button
							type="button"
							aria-label={`${track.name} インサート ${index + 1} バイパス`}
							aria-pressed={slot.bypassed}
							disabled={slot.plugin === 'なし'}
							onClick={() => {
								const inserts = track.inserts.map((s, i) =>
									i === index ? {...s, bypassed: !s.bypassed} : s,
								);
								set({inserts});
							}}
							style={{
								width: 22,
								height: 20,
								background: slot.bypassed ? '#8a6d1f' : '#26262a',
								color: '#e8e8e8',
								border: '1px solid #3a3a3e',
								borderRadius: 2,
								fontSize: 10,
								cursor: slot.plugin === 'なし' ? 'default' : 'pointer',
								opacity: slot.plugin === 'なし' ? 0.35 : 1,
							}}
							data-flx={`voice.studio2.strip.${track.id}.insert-${index}-bypass`}
						>
							B
						</button>
					</div>
				))}
			</div>

			<div data-flx={`voice.studio2.strip.${track.id}.sends`}>
				<div style={labelStyle}>センド</div>
				{isMaster ? (
					<div style={{...wellStyle, color: '#9a9aa0'}}>Master OUT のみ</div>
				) : (
					<>
						<label style={{display: 'block'}}>
							Bus {formatDb(track.sendToBusDb)}
							<input
								type="range"
								min={-60}
								max={12}
								step={fineStep ? 0.1 : 1}
								value={track.sendToBusDb}
								onChange={(event) => set({sendToBusDb: Number(event.target.value)})}
								onClick={(event) => resetOnAlt(event, {sendToBusDb: -60})}
								style={{width: '100%'}}
								data-flx={`voice.studio2.strip.${track.id}.send-bus`}
							/>
						</label>
						<label style={{display: 'block'}}>
							Master {formatDb(track.sendToMasterDb)}
							<input
								type="range"
								min={-60}
								max={12}
								step={fineStep ? 0.1 : 1}
								value={track.sendToMasterDb}
								onChange={(event) => set({sendToMasterDb: Number(event.target.value)})}
								onClick={(event) => resetOnAlt(event, {sendToMasterDb: 0})}
								style={{width: '100%'}}
								data-flx={`voice.studio2.strip.${track.id}.send-master`}
							/>
						</label>
					</>
				)}
			</div>

			<div data-flx={`voice.studio2.strip.${track.id}.io`}>
				<div style={labelStyle}>I/O</div>
				<select
					aria-label={`${track.name} 入力`}
					style={selectStyle}
					value={track.inputSource}
					onChange={(event) => set({inputSource: event.target.value})}
					data-flx={`voice.studio2.strip.${track.id}.input`}
				>
					{INPUT_SOURCES[track.kind].map((source) => (
						<option key={source} value={source}>
							{source}
						</option>
					))}
				</select>
				<select
					aria-label={`${track.name} 出力`}
					style={{...selectStyle, marginTop: 2}}
					value={track.outputDest}
					onChange={(event) => set({outputDest: event.target.value})}
					data-flx={`voice.studio2.strip.${track.id}.output`}
				>
					{OUTPUT_DESTS[track.kind].map((dest) => (
						<option key={dest} value={dest}>
							{dest}
						</option>
					))}
				</select>
			</div>

			<label style={{display: 'block'}} data-flx={`voice.studio2.strip.${track.id}.input-preamp`}>
				<span style={labelStyle}>入力プリアンプ</span> {track.inputPreampPercent}%
				<input
					type="range"
					min={0}
					max={200}
					step={fineStep ? 1 : 5}
					value={track.inputPreampPercent}
					onChange={(event) => set({inputPreampPercent: Number(event.target.value)})}
					onClick={(event) => resetOnAlt(event, {inputPreampPercent: 100})}
					style={{width: '100%'}}
				/>
			</label>

			<label style={{display: 'block'}} data-flx={`voice.studio2.strip.${track.id}.pan`}>
				<span style={labelStyle}>パン</span>{' '}
				{track.pan === 0 ? '中央' : track.pan < 0 ? `L${-track.pan}` : `R${track.pan}`}
				<input
					type="range"
					min={-50}
					max={50}
					step={fineStep ? 1 : 5}
					value={track.pan}
					onChange={(event) => set({pan: Number(event.target.value)})}
					onClick={(event) => resetOnAlt(event, {pan: 0})}
					style={{width: '100%'}}
				/>
			</label>

			<div style={{display: 'flex', gap: 6, height: 168}} data-flx={`voice.studio2.strip.${track.id}.fader-meter`}>
				<div
					style={{
						width: 44,
						height: 168,
						position: 'relative',
						overflow: 'hidden',
						flexShrink: 0,
					}}
				>
					<input
						type="range"
						aria-label={`${track.name} フェーダー`}
						min={-60}
						max={12}
						step={fineStep ? 0.1 : 1}
						value={track.faderDb}
						onChange={(event) => set({faderDb: Number(event.target.value)})}
						onClick={(event) => resetOnAlt(event, {faderDb: 0})}
						style={{
							position: 'absolute',
							width: 150,
							left: -53,
							top: 74,
							transform: 'rotate(-90deg)',
						}}
						data-flx={`voice.studio2.strip.${track.id}.fader`}
					/>
				</div>
				<div style={{flex: 1, display: 'flex', flexDirection: 'column', gap: 2}}>
					<div
						role="meter"
						aria-label={`${track.name} メーター`}
						aria-valuemin={-60}
						aria-valuemax={0}
						aria-valuenow={-60}
						style={{
							flex: 1,
							background: 'linear-gradient(180deg,#7a1f1f 0 8%,#8a6d1f 8% 22%,#1f5c2e 22% 100%)',
							border: '1px inset #3a3a3e',
							borderRadius: 2,
							position: 'relative',
							overflow: 'hidden',
						}}
						data-flx={`voice.studio2.strip.${track.id}.meter`}
					>
						{/* No engine signal yet: full-height mask = -∞. Fixed occupancy. */}
						<div style={{position: 'absolute', inset: 0, background: '#101012'}} />
					</div>
					<div style={{...wellStyle, textAlign: 'center', height: 22}}>{formatDb(track.faderDb)}</div>
					<div style={{textAlign: 'center', color: '#9a9aa0', height: 16}}>ピーク -∞</div>
				</div>
			</div>

			<label style={{display: 'block'}} data-flx={`voice.studio2.strip.${track.id}.output-preamp`}>
				<span style={labelStyle}>出力プリアンプ</span> {track.outputPreampPercent}%
				<input
					type="range"
					min={0}
					max={200}
					step={fineStep ? 1 : 5}
					value={track.outputPreampPercent}
					onChange={(event) => set({outputPreampPercent: Number(event.target.value)})}
					onClick={(event) => resetOnAlt(event, {outputPreampPercent: 100})}
					style={{width: '100%'}}
				/>
			</label>

			<div style={{display: 'flex', gap: 4}} data-flx={`voice.studio2.strip.${track.id}.mute-solo`}>
				<button
					type="button"
					aria-pressed={track.muted}
					onClick={() => set({muted: !track.muted})}
					style={{
						flex: 1,
						height: 24,
						background: track.muted ? '#b58900' : '#26262a',
						color: track.muted ? '#111' : '#e8e8e8',
						border: '1px solid #3a3a3e',
						borderRadius: 2,
						fontWeight: 700,
						cursor: 'pointer',
					}}
					data-flx={`voice.studio2.strip.${track.id}.mute`}
				>
					M
				</button>
				<button
					type="button"
					aria-pressed={track.soloed}
					disabled={isMaster}
					onClick={() => set({soloed: !track.soloed})}
					style={{
						flex: 1,
						height: 24,
						background: track.soloed ? '#2e7d32' : '#26262a',
						color: '#e8e8e8',
						border: '1px solid #3a3a3e',
						borderRadius: 2,
						fontWeight: 700,
						cursor: isMaster ? 'default' : 'pointer',
						opacity: isMaster ? 0.35 : 1,
					}}
					data-flx={`voice.studio2.strip.${track.id}.solo`}
				>
					S
				</button>
			</div>
		</div>
	);
};

export const StudioPanel: React.FC = () => {
	const [tracks, setTracks] = useState<Array<TrackState>>(loadTracks);
	const [fineStep, setFineStep] = useState(false);
	useEffect(() => {
		saveTracks(tracks);
	}, [tracks]);
	return (
		<div
			onKeyDown={(event) => {
				if (event.key === 'Shift') setFineStep(true);
			}}
			onKeyUp={(event) => {
				if (event.key === 'Shift') setFineStep(false);
			}}
			data-flx="voice.studio2.panel"
		>
			<div
				style={{
					height: 44,
					minHeight: 44,
					overflow: 'hidden',
					display: 'flex',
					flexDirection: 'column',
					justifyContent: 'center',
					gap: 2,
				}}
				data-flx="voice.studio2.panel.status"
			>
				<div>
					PTT: <strong>右Ctrl</strong>（ControlRight）初期割当。他のショートカットは初期割当なし。
				</div>
				<div style={{color: '#9a9aa0', fontSize: 12}}>
					48kHz ステレオ / 送信は Master OUT のみ / Alt+クリックでリセット、Shift で微調整
				</div>
			</div>
			<div
				style={{
					display: 'flex',
					gap: 8,
					overflowX: 'auto',
					paddingBottom: 8,
					background: '#171719',
					borderRadius: 6,
					padding: 8,
					boxSizing: 'border-box',
				}}
				data-flx="voice.studio2.panel.strips"
			>
				{tracks.map((track) => (
					<TrackStrip
						key={track.id}
						track={track}
						fineStep={fineStep}
						onChange={(next) => setTracks((prev) => prev.map((t) => (t.id === next.id ? next : t)))}
						data-flx={`voice.studio2.panel.strip.${track.id}`}
					/>
				))}
			</div>
		</div>
	);
};

export default StudioPanel;
