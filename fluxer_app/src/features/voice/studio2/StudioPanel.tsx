// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useEffect, useRef, useState} from 'react';
import {STUDIO_PROFILE_STORAGE_KEY, studioEngine} from './engine';

// Studio mixer panel (audio settings). Self-contained UI: state lives in a
// single localStorage profile shared with the Discord settings tab and the
// debug log section. The mixer graph runs inside the base voice input
// AudioContext (AF1): during a call its Master OUT is the published track,
// outside a call the same context lease drives a preview. This panel only
// controls that graph; it never creates a second context or capture.
// Layout occupancy is fixed: strips, meter wells and the
// status line keep their size whether or not a status message is present, so
// the settings page never shifts or loses its scroll position.

export {STUDIO_PROFILE_STORAGE_KEY};

const INSERT_OPTIONS = ['なし', 'iEQ', 'iGATE', 'iCOMP', 'iLIMIT', 'VST3'] as const;
type InsertOption = (typeof INSERT_OPTIONS)[number];

interface InsertSlot {
	plugin: InsertOption;
	bypassed: boolean;
	inactive?: boolean;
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
	soloSafe?: boolean;
	off?: boolean;
	monitor?: boolean;
	color?: string;
	panLeft?: number;
	panRight?: number;
}

const emptyInserts = (): Array<InsertSlot> =>
	Array.from({length: 10}, () => ({plugin: 'なし' as InsertOption, bypassed: false}));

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
		soloSafe: false,
		off: false,
		monitor: false,
		panLeft: -50,
		panRight: 50,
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
		soloSafe: false,
		off: false,
		monitor: false,
		panLeft: -50,
		panRight: 50,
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
		soloSafe: false,
		off: false,
		monitor: false,
		panLeft: -50,
		panRight: 50,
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
		soloSafe: false,
		off: false,
		monitor: false,
		panLeft: -50,
		panRight: 50,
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

// Reference console values (shared-request StudioMixerPanel/ChannelStrip
// console overrides, distilled): flat #262628 bank, #2e2e30 strips
// (Master #333335), hairline #141415, radius 0/2, text #d9d9d9/#9c9c9c.
const KIND_COLOR: Record<TrackState['kind'], string> = {
	'fixed-mono': '#2fbfa5',
	'extra-stereo': '#4a90d9',
	bus: '#d9a441',
	master: '#c94f42',
};
export const TRACK_COLORS = ['#2fbfa5','#4a90d9','#9b6dd6','#d94a7a','#d94a4a','#d97a2b','#d9a441','#7ab648','#4ab6c9','#8a8f98'] as const;
const KIND_LABEL: Record<TrackState['kind'], string> = {
	'fixed-mono': 'VOICE IN',
	'extra-stereo': 'INPUT',
	bus: 'BUS',
	master: 'MASTER',
};
const stripStyle = (isMaster: boolean): React.CSSProperties => ({
	width: isMaster ? 136 : 120,
	minWidth: isMaster ? 136 : 120,
	maxWidth: isMaster ? 136 : 120,
	boxSizing: 'border-box',
	background: isMaster ? '#333335' : '#2e2e30',
	borderInlineEnd: '1px solid #141415',
	borderInlineStart: isMaster ? '2px solid #101011' : undefined,
	borderRadius: 0,
	color: '#d9d9d9',
	padding: '0 4px 4px',
	display: 'flex',
	flexDirection: 'column',
	gap: 0,
	fontSize: 11,
	flex: 'none',
});
const wellStyle: React.CSSProperties = {
	background: '#1b1b1d',
	border: 'none',
	borderRadius: 2,
	padding: '2px 4px',
	minHeight: 20,
	boxSizing: 'border-box',
};
const selectStyle: React.CSSProperties = {
	width: '100%',
	background: '#1b1b1d',
	color: '#d9d9d9',
	border: 'none',
	borderRadius: 2,
	fontSize: 11,
	height: 20,
	boxSizing: 'border-box',
};
const labelStyle: React.CSSProperties = {
	color: '#9c9c9c',
	fontSize: 10,
	fontWeight: 700,
	letterSpacing: '0.04em',
	textTransform: 'uppercase',
};
const sectionStyle: React.CSSProperties = {
	boxSizing: 'border-box',
	padding: '3px 0',
	borderBottom: '1px solid rgba(255,255,255,0.09)',
};

// Rotary knob (reference preamp/pan): 26px #3d3d40 disc, vertical drag,
// Alt+click reset, Shift fine step via step prop. Accessible as slider.
interface KnobProps {
	label: string;
	value: number;
	min: number;
	max: number;
	step: number;
	resetValue: number;
	onChange: (value: number) => void;
	'data-flx'?: string;
}
const Knob: React.FC<KnobProps> = ({label, value, min, max, step, resetValue, onChange, ...rest}) => {
	const fraction = (value - min) / (max - min);
	const angle = -135 + fraction * 270;
	const clamp = (v: number) => Math.min(max, Math.max(min, Math.round(v / step) * step));
	return (
		<div
			role="slider"
			aria-label={label}
			aria-valuemin={min}
			aria-valuemax={max}
			aria-valuenow={value}
			tabIndex={0}
			data-flx={rest['data-flx']}
			onKeyDown={(event) => {
				if (event.key === 'ArrowUp' || event.key === 'ArrowRight') onChange(clamp(value + step));
				if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') onChange(clamp(value - step));
			}}
			onPointerDown={(event) => {
				if (event.altKey) {
					onChange(resetValue);
					return;
				}
				const startY = event.clientY;
				const startValue = value;
				const move = (e: PointerEvent) => {
					const delta = ((startY - e.clientY) / 120) * (max - min);
					onChange(clamp(startValue + delta));
				};
				const up = () => {
					window.removeEventListener('pointermove', move);
					window.removeEventListener('pointerup', up);
				};
				window.addEventListener('pointermove', move);
				window.addEventListener('pointerup', up);
			}}
			style={{
				width: 26,
				height: 26,
				borderRadius: '50%',
				background: '#3d3d40',
				border: '1px solid #141415',
				boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.08)',
				position: 'relative',
				cursor: 'ns-resize',
				touchAction: 'none',
				flex: 'none',
			}}
		>
			<div
				style={{
					position: 'absolute',
					left: '50%',
					top: 2,
					width: 2,
					height: 10,
					marginLeft: -1,
					borderRadius: 1,
					background: '#d9d9d9',
					transformOrigin: '50% 11px',
					transform: `rotate(${angle}deg)`,
				}}
			/>
		</div>
	);
};

function formatDb(db: number): string {
	return db <= -60 ? '-∞ dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

interface TrackStripProps {
	peakDb?: number;
	track: TrackState;
	fineStep: boolean;
	onChange: (next: TrackState) => void;
}

const TrackStrip: React.FC<TrackStripProps> = ({track, fineStep, onChange, peakDb = -Infinity}) => {
	const set = (patch: Partial<TrackState>) => onChange({...track, ...patch});
	const resetOnAlt = (event: React.MouseEvent, patch: Partial<TrackState>) => {
		if (event.altKey) {
			event.preventDefault();
			set(patch);
		}
	};
	const isMaster = track.kind === 'master';
	const kindColor = track.color ?? KIND_COLOR[track.kind];
	const [renaming, setRenaming] = useState(false);
	const [colorOpen, setColorOpen] = useState(false);
	const stateButton = (active: boolean, activeBg: string, activeColor: string): React.CSSProperties => ({
		width: 26,
		height: 22,
		minHeight: 22,
		padding: 0,
		background: active ? activeBg : '#3a3a3d',
		color: active ? activeColor : '#bdbdbd',
		border: '1px solid #141415',
		borderRadius: 2,
		fontSize: 10,
		fontWeight: 700,
		cursor: 'pointer',
		flex: 'none',
	});
	return (
		<div style={stripStyle(isMaster)} data-kind={track.kind === 'extra-stereo' ? 'daw' : track.kind} data-flx={`voice.studio2.strip.${track.id}`}>
			{/* color bar (reference: 4px kind color, full bleed) */}
			<div style={{height: 4, marginInline: -4, background: kindColor, flex: 'none'}} />
			<div
				style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 20, minHeight: 20}}
			>
				<span style={labelStyle}>{KIND_LABEL[track.kind]}</span>
				{isMaster ? (
					<span style={{fontSize: 9, color: '#9c9c9c', fontVariantNumeric: 'tabular-nums'}} data-flx="voice.studio2.strip.master-latency">
						LATENCY {track.inserts.filter((sl) => sl.plugin !== 'なし' && !sl.bypassed && !sl.inactive).length * 0}ms
					</span>
				) : null}
				{peakDb >= 0 ? (
					<span
						style={{
							width: 26,
							height: 18,
							borderRadius: 2,
							background: '#f5c518',
							color: '#1a1a1a',
							fontSize: 10,
							fontWeight: 800,
							textAlign: 'center',
							lineHeight: '18px',
						}}
					>
						!
					</span>
				) : null}
			</div>

			{/* IN PRE (reference 64px section; spec: input preamp 0-200% at入口) */}
			<div style={{...sectionStyle, height: 64}} data-flx={`voice.studio2.strip.${track.id}.input-preamp`}>
				<div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
					<span style={labelStyle}>IN PRE</span>
					<span
						aria-hidden
						style={{
							width: 8,
							height: 8,
							borderRadius: 2,
							background: peakDb >= 0 ? '#e5392e' : '#1b1b1d',
						}}
					/>
				</div>
				<div style={{display: 'flex', alignItems: 'center', gap: 6, marginTop: 4}}>
					<Knob
						label={`${track.name} 入力プリアンプ`}
						value={track.inputPreampPercent}
						min={0}
						max={200}
						step={fineStep ? 1 : 5}
						resetValue={100}
						onChange={(v) => set({inputPreampPercent: v})}
					/>
					<span style={{fontVariantNumeric: 'tabular-nums', width: 56}}>
						{track.inputPreampPercent}%
						<br />
						<span style={{color: '#9c9c9c'}}>
							{track.inputPreampPercent === 0
								? '-∞ dB'
								: `${(20 * Math.log10(track.inputPreampPercent / 100)).toFixed(1)} dB`}
						</span>
					</span>
				</div>
			</div>

			{/* Inserts A-J (reference slot rows 18px) */}
			<div
				style={{...sectionStyle, height: 196}}
				aria-label={`${track.name} インサート`}
				data-flx={`voice.studio2.strip.${track.id}.inserts`}
			>
				{track.inserts.map((slot, index) => (
					<div key={index} style={{display: 'flex', gap: 2, marginTop: 1, alignItems: 'center'}}>
						<span style={{width: 10, color: '#8f8f8f', fontSize: 10, flex: 'none'}}>
							{String.fromCharCode(65 + index)}
						</span>
						<select
							className={slot.inactive ? 'studio2-slot slotInactive' : slot.plugin === 'なし' ? 'studio2-slot studio2-slot-empty' : 'studio2-slot'}
							aria-label={`${track.name} インサート ${index + 1}`}
							style={{
								...selectStyle,
								flex: 1,
								height: 18,
								fontSize: 10,
								padding: '0 4px',
								background: slot.inactive ? '#2a2a2c' : slot.bypassed ? '#323234' : slot.plugin === 'なし' ? '#1b1b1d' : '#3a3a3d',
								color: slot.inactive ? '#767676' : slot.bypassed ? '#8a8a8a' : slot.plugin === 'なし' ? '#6f6f6f' : '#e2e2e2',
								fontStyle: slot.inactive ? 'italic' : 'normal',
							}}
							value={slot.plugin}
							onChange={(event) => {
								const inserts = track.inserts.map((sl, i) =>
									i === index ? {...sl, plugin: event.target.value as InsertOption} : sl,
								);
								set({inserts});
							}}
							data-flx={`voice.studio2.strip.${track.id}.insert-${index}`}
						>
							{INSERT_OPTIONS.map((option) => (
								<option key={option} value={option}>
									{option === 'なし' ? '—' : option}
								</option>
							))}
						</select>
						<button
							type="button"
							aria-label={`${track.name} インサート ${index + 1} バイパス`}
							aria-pressed={slot.bypassed}
							disabled={slot.plugin === 'なし'}
							onClick={(event) => {
								const inserts = track.inserts.map((sl, i) =>
									i === index
										? event.altKey
											? {...sl, inactive: !sl.inactive}
											: {...sl, bypassed: !sl.bypassed}
										: sl,
								);
								set({inserts});
							}}
							style={{
								width: 18,
								height: 18,
								background: slot.bypassed ? '#323234' : '#3a3a3d',
								color: slot.bypassed ? '#8a8a8a' : '#bdbdbd',
								border: '1px solid #141415',
								borderRadius: 2,
								fontSize: 10,
								cursor: slot.plugin === 'なし' ? 'default' : 'pointer',
								opacity: slot.plugin === 'なし' ? 0.35 : 1,
								flex: 'none',
							}}
							data-flx={`voice.studio2.strip.${track.id}.insert-${index}-bypass`}
						>
							B
						</button>
					</div>
				))}
			</div>

			{/* Sends (reference slot column; values inline) */}
			<div
				style={{...sectionStyle, height: 196}}
				aria-label={`${track.name} センド`}
				data-flx={`voice.studio2.strip.${track.id}.sends`}
			>
				{isMaster ? (
					<div style={{...wellStyle, color: '#9c9c9c', height: 18, lineHeight: '18px', padding: '0 4px'}}>
						Master OUT のみ
					</div>
				) : (
					(
						[
							{letter: 'A', name: 'Bus', value: track.sendToBusDb, key: 'sendToBusDb', reset: -60},
							{letter: 'B', name: 'Master', value: track.sendToMasterDb, key: 'sendToMasterDb', reset: 0},
						] as const
					).map((send) => (
						<div key={send.key} style={{marginTop: 1}}>
							<div
								style={{
									display: 'flex',
									gap: 2,
									alignItems: 'center',
									height: 18,
									padding: '0 4px',
									borderRadius: 2,
									background: send.value <= -60 ? '#1b1b1d' : '#3a3a3d',
									color: send.value <= -60 ? '#6f6f6f' : '#e2e2e2',
									fontSize: 10,
								}}
							>
								<span style={{width: 10, color: '#8f8f8f'}}>{send.letter}</span>
								<span style={{flex: 1, overflow: 'hidden', whiteSpace: 'nowrap'}}>{send.name}</span>
								<span style={{fontVariantNumeric: 'tabular-nums'}}>{formatDb(send.value)}</span>
							</div>
							<input
								type="range"
								aria-label={`${track.name} センド ${send.name}`}
								min={-60}
								max={12}
								step={fineStep ? 0.1 : 1}
								value={send.value}
								onChange={(event) => set({[send.key]: Number(event.target.value)} as Partial<TrackState>)}
								onClick={(event) => resetOnAlt(event, {[send.key]: send.reset} as Partial<TrackState>)}
								style={{width: '100%', height: 14, margin: 0}}
								data-flx={`voice.studio2.strip.${track.id}.send-${send.name.toLowerCase()}`}
							/>
						</div>
					))
				)}
			</div>

			{/* I/O (reference 50px, IN/OUT tags) */}
			<div style={{...sectionStyle, height: 50}} data-flx={`voice.studio2.strip.${track.id}.io`}>
				<div style={{display: 'flex', gap: 2, alignItems: 'center', height: 20}}>
					<span style={{...labelStyle, width: 26, flex: 'none'}}>IN</span>
					<select
						aria-label={`${track.name} 入力`}
						style={{...selectStyle, flex: 1}}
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
				</div>
				<div style={{display: 'flex', gap: 2, alignItems: 'center', height: 20, marginTop: 1}}>
					<span style={{...labelStyle, width: 26, flex: 'none'}}>OUT</span>
					<select
						aria-label={`${track.name} 出力`}
						style={{...selectStyle, flex: 1}}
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
			</div>

			{/* Pan: dualPan (L/R knobs) for stereo/bus, single knob otherwise */}
			<div
				style={{...sectionStyle, height: 40, display: 'flex', alignItems: 'center', gap: 6}}
				data-flx={`voice.studio2.strip.${track.id}.pan`}
			>
				{track.kind === 'extra-stereo' || track.kind === 'bus' ? (
					<div className="dualPan" style={{display: 'flex', alignItems: 'center', gap: 4}} data-flx={`voice.studio2.strip.${track.id}.dual-pan`}>
						<Knob label={`${track.name} Lパン`} value={track.panLeft ?? -50} min={-50} max={50} step={fineStep ? 1 : 5} resetValue={-50} onChange={(v) => set({panLeft: v})} />
						<Knob label={`${track.name} Rパン`} value={track.panRight ?? 50} min={-50} max={50} step={fineStep ? 1 : 5} resetValue={50} onChange={(v) => set({panRight: v})} />
						<span style={{fontSize: 9, fontVariantNumeric: 'tabular-nums'}}>{track.panLeft ?? -50}/{track.panRight ?? 50}</span>
					</div>
				) : (
					<>
						<Knob
							label={`${track.name} パン`}
							value={track.pan}
							min={-50}
							max={50}
							step={fineStep ? 1 : 5}
							resetValue={0}
							onChange={(v) => set({pan: v})}
						/>
						<span style={{width: 32, fontWeight: 700, fontVariantNumeric: 'tabular-nums'}}>
							{track.pan === 0 ? 'C' : track.pan < 0 ? `L${-track.pan}` : `R${track.pan}`}
						</span>
					</>
				)}
			</div>

			{/* Fader + meter (reference 176px, scale / fader / 9px meter) */}
			<div
				style={{display: 'flex', gap: 2, height: 176, paddingTop: 12, boxSizing: 'border-box', justifyContent: 'center'}}
				data-flx={`voice.studio2.strip.${track.id}.fader-meter`}
			>
				<div
					aria-hidden
					style={{
						width: 22,
						display: 'flex',
						flexDirection: 'column',
						justifyContent: 'space-between',
						fontSize: 9,
						color: '#9c9c9c',
						textAlign: 'right',
						fontVariantNumeric: 'tabular-nums',
					}}
				>
					{['+12', '+6', '0', '-5', '-10', '-15', '-20', '-30', '-40', '-60'].map((mark) => (
						<span key={mark} style={mark === '0' ? {color: '#fff', fontWeight: 700} : undefined}>
							{mark}
						</span>
					))}
				</div>
				<div style={{width: 32, position: 'relative', overflow: 'hidden', flex: 'none'}}>
					<div
						aria-hidden
						style={{
							position: 'absolute',
							left: '50%',
							top: 0,
							bottom: 0,
							width: 3,
							marginLeft: -1,
							background: '#141415',
							boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.07)',
						}}
					/>
					<input
						type="range"
						aria-label={`${track.name} フェーダー`}
						min={-60}
						max={12}
						step={fineStep ? 0.1 : 1}
						value={track.faderDb}
						onChange={(event) => set({faderDb: Number(event.target.value)})}
						onClick={(event) => resetOnAlt(event, {faderDb: 0})}
						className="studio2-fader"
						style={{
							position: 'absolute',
							width: 150,
							left: -59,
							top: 74,
							transform: 'rotate(-90deg)',
						}}
						data-flx={`voice.studio2.strip.${track.id}.fader`}
					/>
				</div>
				<div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2}}>
					<span
						aria-hidden
						style={{width: 8, height: 8, borderRadius: 2, background: peakDb >= 0 ? '#e5392e' : '#1b1b1d', flex: 'none'}}
					/>
					<div
						role="meter"
						aria-label={`${track.name} メーター`}
						aria-valuemin={-60}
						aria-valuemax={0}
						aria-valuenow={Math.max(-60, Math.min(0, peakDb))}
						style={{
							width: 9,
							flex: 1,
							background: 'linear-gradient(180deg,#e5392e 0 1%,#f5c518 1% 10%,#35c759 10% 100%)',
							border: '1px solid #141415',
							borderRadius: 0,
							position: 'relative',
							overflow: 'hidden',
						}}
						data-flx={`voice.studio2.strip.${track.id}.meter`}
					>
						<div
							style={{
								position: 'absolute',
								left: 0,
								right: 0,
								top: 0,
								height: `${Math.min(100, Math.max(0, (-peakDb / 60) * 100))}%`,
								background: '#1b1b1d',
							}}
						/>
						<div
							aria-hidden
							style={{
								position: 'absolute',
								inset: 0,
								background:
									'repeating-linear-gradient(to top, transparent 0 5px, rgba(0,0,0,0.55) 5px 6px)',
							}}
						/>
					</div>
				</div>
				<div
					aria-hidden
					style={{
						width: 22,
						display: 'flex',
						flexDirection: 'column',
						justifyContent: 'space-between',
						fontSize: 9,
						color: '#9c9c9c',
						fontVariantNumeric: 'tabular-nums',
					}}
				>
					{['0', '-6', '-12', '-18', '-24', '-30', '-40', '-50', '-60'].map((mark) => (
						<span key={mark} style={mark === '-6' ? {color: '#f5c518'} : mark === '0' ? {color: '#fff', fontWeight: 700} : undefined}>
							{mark}
						</span>
					))}
				</div>
			</div>

			{/* Readout (reference 28px) */}
			<div
				style={{height: 28, padding: '3px 0', boxSizing: 'border-box', display: 'flex', gap: 4, alignItems: 'center', justifyContent: 'center'}}
			>
				<span
					style={{
						...wellStyle,
						width: 56,
						height: 22,
						lineHeight: '22px',
						padding: '0 4px',
						textAlign: 'center',
						fontWeight: 700,
						fontVariantNumeric: 'tabular-nums',
					}}
				>
					{track.faderDb.toFixed(1)}
				</span>
				<span style={{color: '#9c9c9c'}}>dB</span>
			</div>

			{/* OUT PRE: spec requires output preamp after fader, before mute
			    (reference has none; spec wins, kept in signal order). */}
			<div
				style={{display: 'flex', alignItems: 'center', gap: 6, height: 32}}
				data-flx={`voice.studio2.strip.${track.id}.output-preamp`}
			>
				<span style={labelStyle}>OUT PRE</span>
				<Knob
					label={`${track.name} 出力プリアンプ`}
					value={track.outputPreampPercent}
					min={0}
					max={200}
					step={fineStep ? 1 : 5}
					resetValue={100}
					onChange={(v) => set({outputPreampPercent: v})}
				/>
				<span style={{fontVariantNumeric: 'tabular-nums'}}>{track.outputPreampPercent}%</span>
			</div>

			{/* State buttons: OFF / S (Ctrl=SoloSafe) / M / I monitor */}
			<div
				style={{display: 'flex', gap: 3, height: 26, paddingTop: 3, boxSizing: 'border-box'}}
				data-flx={`voice.studio2.strip.${track.id}.mute-solo`}
			>
				<button
					type="button"
					aria-label={`${track.name} トラックオフ`}
					aria-pressed={track.off === true}
					title="トラックオフ（無効化）: 音声停止、設定保持。ミュートとは別"
					onClick={() => set({off: !track.off})}
					className={track.off ? 'offActive' : undefined}
					style={track.off ? {...stateButton(true, '#555558', '#fff'), width: 30} : {...stateButton(false, '#555558', '#fff'), width: 30}}
					data-flx={`voice.studio2.strip.${track.id}.track-off`}
				>
					OFF
				</button>
				<button
					type="button"
					aria-label={`${track.name} ソロ（CtrlでSoloSafe）`}
					aria-pressed={track.soloed}
					disabled={isMaster}
					onClick={(event) => {
						if (event.ctrlKey || event.metaKey) set({soloSafe: !track.soloSafe});
						else set({soloed: !track.soloed});
					}}
					className={track.soloSafe ? 'safeActive' : undefined}
					style={{
						...stateButton(track.soloed, '#f5c518', '#161616'),
						opacity: isMaster ? 0.35 : 1,
						boxShadow: track.soloSafe ? 'inset 0 0 0 2px #4da3ff' : undefined,
					borderColor: track.soloed ? '#e8c832' : '#141415',
					}}
					data-flx={`voice.studio2.strip.${track.id}.solo`}
				>
					S
				</button>
				<button
					type="button"
					aria-label={`${track.name} ミュート`}
					aria-pressed={track.muted}
					onClick={() => set({muted: !track.muted})}
					style={stateButton(track.muted, '#e08a1e', '#161616')}
					data-flx={`voice.studio2.strip.${track.id}.mute`}
				>
					M
				</button>
				<button
					type="button"
					aria-label={`${track.name} 入力モニター`}
					aria-pressed={track.monitor === true}
					onClick={() => set({monitor: !track.monitor})}
					style={stateButton(track.monitor === true, '#35c759', '#0c2416')}
					data-flx={`voice.studio2.strip.${track.id}.monitor`}
				>
					I
				</button>
			</div>

			{/* Name plate: bottom kind/track-color band; double-click rename,
			    click color bar for TRACK_COLORS palette (incl. daw #9b6dd6) */}
			{colorOpen ? (
				<div style={{display: 'flex', flexWrap: 'wrap', gap: 2, padding: '2px 0'}} data-flx={`voice.studio2.strip.${track.id}.color-palette`}>
					{TRACK_COLORS.map((c) => (
						<button key={c} type="button" aria-label={`色 ${c}`} aria-pressed={kindColor === c}
							onClick={() => {set({color: c}); setColorOpen(false);}}
							style={{width: 16, height: 16, background: c, border: kindColor === c ? '2px solid #fff' : '1px solid #141415', borderRadius: 2, padding: 0, cursor: 'pointer'}} />
					))}
				</div>
			) : null}
			{renaming ? (
				<input
					className="renameInput"
					aria-label={`${track.name} 名前変更`}
					defaultValue={track.name}
					autoFocus
					onBlur={(event) => {set({name: event.target.value.trim() || track.name}); setRenaming(false);}}
					onKeyDown={(event) => {if (event.key === 'Enter') (event.target as HTMLInputElement).blur();}}
					style={{height: 24, margin: '4px -4px -4px', width: 'calc(100% + 8px)', boxSizing: 'border-box', background: '#1b1b1d', color: '#d9d9d9', border: 'none', textAlign: 'center', fontSize: 11, fontWeight: 700}}
					data-flx={`voice.studio2.strip.${track.id}.rename`}
				/>
			) : (
				<div
					title="ダブルクリックで名前変更 / クリックで色変更"
					onDoubleClick={() => setRenaming(true)}
					onClick={() => setColorOpen((v) => !v)}
					style={{
						height: 24,
						margin: '4px -4px -4px',
						padding: '4px 3px',
						boxSizing: 'border-box',
						background: kindColor,
						color: isMaster ? '#fff' : '#101012',
						fontSize: 11,
						fontWeight: 700,
						lineHeight: '16px',
						textAlign: 'center',
						overflow: 'hidden',
						whiteSpace: 'nowrap',
						textOverflow: 'ellipsis',
						cursor: 'pointer',
					}}
					data-flx={`voice.studio2.strip.${track.id}.name`}
				>
					{track.name}
				</div>
			)}
		</div>
	);
};

function formatDb(db: number): string {
	return db <= -60 ? '-∞ dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

interface TrackStripProps {
	peakDb?: number;
	track: TrackState;
	fineStep: boolean;
	onChange: (next: TrackState) => void;
}

const TrackStrip: React.FC<TrackStripProps> = ({track, fineStep, onChange, peakDb = -Infinity}) => {
	const set = (patch: Partial<TrackState>) => onChange({...track, ...patch});
	const resetOnAlt = (event: React.MouseEvent, patch: Partial<TrackState>) => {
		if (event.altKey) {
			event.preventDefault();
			set(patch);
		}
	};
	const isMaster = track.kind === 'master';
	const kindColor = track.color ?? KIND_COLOR[track.kind];
	const [renaming, setRenaming] = useState(false);
	const [colorOpen, setColorOpen] = useState(false);
	const stateButton = (active: boolean, activeBg: string, activeColor: string): React.CSSProperties => ({
		width: 26,
		height: 22,
		minHeight: 22,
		padding: 0,
		background: active ? activeBg : '#3a3a3d',
		color: active ? activeColor : '#bdbdbd',
		border: '1px solid #141415',
		borderRadius: 2,
		fontSize: 10,
		fontWeight: 700,
		cursor: 'pointer',
		flex: 'none',
	});
	return (
		<div style={stripStyle(isMaster)} data-kind={track.kind === 'extra-stereo' ? 'daw' : track.kind} data-flx={`voice.studio2.strip.${track.id}`}>
			{/* color bar (reference: 4px kind color, full bleed) */}
			<div style={{height: 4, marginInline: -4, background: kindColor, flex: 'none'}} />
			<div
				style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 20, minHeight: 20}}
			>
				<span style={labelStyle}>{KIND_LABEL[track.kind]}</span>
				{peakDb >= 0 ? (
					<span
						style={{
							width: 26,
							height: 18,
							borderRadius: 2,
							background: '#f5c518',
							color: '#1a1a1a',
							fontSize: 10,
							fontWeight: 800,
							textAlign: 'center',
							lineHeight: '18px',
						}}
					>
						!
					</span>
				) : null}
			</div>

			{/* IN PRE (reference 64px section; spec: input preamp 0-200% at入口) */}
			<div style={{...sectionStyle, height: 64}} data-flx={`voice.studio2.strip.${track.id}.input-preamp`}>
				<div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
					<span style={labelStyle}>IN PRE</span>
					<span
						aria-hidden
						style={{
							width: 8,
							height: 8,
							borderRadius: 2,
							background: peakDb >= 0 ? '#e5392e' : '#1b1b1d',
						}}
					/>
				</div>
				<div style={{display: 'flex', alignItems: 'center', gap: 6, marginTop: 4}}>
					<Knob
						label={`${track.name} 入力プリアンプ`}
						value={track.inputPreampPercent}
						min={0}
						max={200}
						step={fineStep ? 1 : 5}
						resetValue={100}
						onChange={(v) => set({inputPreampPercent: v})}
					/>
					<span style={{fontVariantNumeric: 'tabular-nums', width: 56}}>
						{track.inputPreampPercent}%
						<br />
						<span style={{color: '#9c9c9c'}}>
							{track.inputPreampPercent === 0
								? '-∞ dB'
								: `${(20 * Math.log10(track.inputPreampPercent / 100)).toFixed(1)} dB`}
						</span>
					</span>
				</div>
			</div>

			{/* Inserts A-J (reference slot rows 18px) */}
			<div
				style={{...sectionStyle, height: 196}}
				aria-label={`${track.name} インサート`}
				data-flx={`voice.studio2.strip.${track.id}.inserts`}
			>
				{track.inserts.map((slot, index) => (
					<div key={index} style={{display: 'flex', gap: 2, marginTop: 1, alignItems: 'center'}}>
						<span style={{width: 10, color: '#8f8f8f', fontSize: 10, flex: 'none'}}>
							{String.fromCharCode(65 + index)}
						</span>
						<select
							className={slot.inactive ? 'studio2-slot slotInactive' : slot.plugin === 'なし' ? 'studio2-slot studio2-slot-empty' : 'studio2-slot'}
							aria-label={`${track.name} インサート ${index + 1}`}
							style={{
								...selectStyle,
								flex: 1,
								height: 18,
								fontSize: 10,
								padding: '0 4px',
								background: slot.inactive ? '#2a2a2c' : slot.bypassed ? '#323234' : slot.plugin === 'なし' ? '#1b1b1d' : '#3a3a3d',
								color: slot.inactive ? '#767676' : slot.bypassed ? '#8a8a8a' : slot.plugin === 'なし' ? '#6f6f6f' : '#e2e2e2',
								fontStyle: slot.inactive ? 'italic' : 'normal',
							}}
							value={slot.plugin}
							onChange={(event) => {
								const inserts = track.inserts.map((sl, i) =>
									i === index ? {...sl, plugin: event.target.value as InsertOption} : sl,
								);
								set({inserts});
							}}
							data-flx={`voice.studio2.strip.${track.id}.insert-${index}`}
						>
							{INSERT_OPTIONS.map((option) => (
								<option key={option} value={option}>
									{option === 'なし' ? '—' : option}
								</option>
							))}
						</select>
						<button
							type="button"
							aria-label={`${track.name} インサート ${index + 1} バイパス`}
							aria-pressed={slot.bypassed}
							disabled={slot.plugin === 'なし'}
							onClick={(event) => {
								const inserts = track.inserts.map((sl, i) =>
									i === index
										? event.altKey
											? {...sl, inactive: !sl.inactive}
											: {...sl, bypassed: !sl.bypassed}
										: sl,
								);
								set({inserts});
							}}
							style={{
								width: 18,
								height: 18,
								background: slot.bypassed ? '#323234' : '#3a3a3d',
								color: slot.bypassed ? '#8a8a8a' : '#bdbdbd',
								border: '1px solid #141415',
								borderRadius: 2,
								fontSize: 10,
								cursor: slot.plugin === 'なし' ? 'default' : 'pointer',
								opacity: slot.plugin === 'なし' ? 0.35 : 1,
								flex: 'none',
							}}
							data-flx={`voice.studio2.strip.${track.id}.insert-${index}-bypass`}
						>
							B
						</button>
					</div>
				))}
			</div>

			{/* Sends (reference slot column; values inline) */}
			<div
				style={{...sectionStyle, height: 196}}
				aria-label={`${track.name} センド`}
				data-flx={`voice.studio2.strip.${track.id}.sends`}
			>
				{isMaster ? (
					<div style={{...wellStyle, color: '#9c9c9c', height: 18, lineHeight: '18px', padding: '0 4px'}}>
						Master OUT のみ
					</div>
				) : (
					(
						[
							{letter: 'A', name: 'Bus', value: track.sendToBusDb, key: 'sendToBusDb', reset: -60},
							{letter: 'B', name: 'Master', value: track.sendToMasterDb, key: 'sendToMasterDb', reset: 0},
						] as const
					).map((send) => (
						<div key={send.key} style={{marginTop: 1}}>
							<div
								style={{
									display: 'flex',
									gap: 2,
									alignItems: 'center',
									height: 18,
									padding: '0 4px',
									borderRadius: 2,
									background: send.value <= -60 ? '#1b1b1d' : '#3a3a3d',
									color: send.value <= -60 ? '#6f6f6f' : '#e2e2e2',
									fontSize: 10,
								}}
							>
								<span style={{width: 10, color: '#8f8f8f'}}>{send.letter}</span>
								<span style={{flex: 1, overflow: 'hidden', whiteSpace: 'nowrap'}}>{send.name}</span>
								<span style={{fontVariantNumeric: 'tabular-nums'}}>{formatDb(send.value)}</span>
							</div>
							<input
								type="range"
								aria-label={`${track.name} センド ${send.name}`}
								min={-60}
								max={12}
								step={fineStep ? 0.1 : 1}
								value={send.value}
								onChange={(event) => set({[send.key]: Number(event.target.value)} as Partial<TrackState>)}
								onClick={(event) => resetOnAlt(event, {[send.key]: send.reset} as Partial<TrackState>)}
								style={{width: '100%', height: 14, margin: 0}}
								data-flx={`voice.studio2.strip.${track.id}.send-${send.name.toLowerCase()}`}
							/>
						</div>
					))
				)}
			</div>

			{/* I/O (reference 50px, IN/OUT tags) */}
			<div style={{...sectionStyle, height: 50}} data-flx={`voice.studio2.strip.${track.id}.io`}>
				<div style={{display: 'flex', gap: 2, alignItems: 'center', height: 20}}>
					<span style={{...labelStyle, width: 26, flex: 'none'}}>IN</span>
					<select
						aria-label={`${track.name} 入力`}
						style={{...selectStyle, flex: 1}}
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
				</div>
				<div style={{display: 'flex', gap: 2, alignItems: 'center', height: 20, marginTop: 1}}>
					<span style={{...labelStyle, width: 26, flex: 'none'}}>OUT</span>
					<select
						aria-label={`${track.name} 出力`}
						style={{...selectStyle, flex: 1}}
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
			</div>

			{/* Pan: dualPan (L/R knobs) for stereo/bus, single knob otherwise */}
			<div
				style={{...sectionStyle, height: 40, display: 'flex', alignItems: 'center', gap: 6}}
				data-flx={`voice.studio2.strip.${track.id}.pan`}
			>
				{track.kind === 'extra-stereo' || track.kind === 'bus' ? (
					<div className="dualPan" style={{display: 'flex', alignItems: 'center', gap: 4}} data-flx={`voice.studio2.strip.${track.id}.dual-pan`}>
						<Knob label={`${track.name} Lパン`} value={track.panLeft ?? -50} min={-50} max={50} step={fineStep ? 1 : 5} resetValue={-50} onChange={(v) => set({panLeft: v})} />
						<Knob label={`${track.name} Rパン`} value={track.panRight ?? 50} min={-50} max={50} step={fineStep ? 1 : 5} resetValue={50} onChange={(v) => set({panRight: v})} />
						<span style={{fontSize: 9, fontVariantNumeric: 'tabular-nums'}}>{track.panLeft ?? -50}/{track.panRight ?? 50}</span>
					</div>
				) : (
					<>
						<Knob
							label={`${track.name} パン`}
							value={track.pan}
							min={-50}
							max={50}
							step={fineStep ? 1 : 5}
							resetValue={0}
							onChange={(v) => set({pan: v})}
						/>
						<span style={{width: 32, fontWeight: 700, fontVariantNumeric: 'tabular-nums'}}>
							{track.pan === 0 ? 'C' : track.pan < 0 ? `L${-track.pan}` : `R${track.pan}`}
						</span>
					</>
				)}
			</div>

			{/* Fader + meter (reference 176px, scale / fader / 9px meter) */}
			<div
				style={{display: 'flex', gap: 2, height: 176, paddingTop: 12, boxSizing: 'border-box', justifyContent: 'center'}}
				data-flx={`voice.studio2.strip.${track.id}.fader-meter`}
			>
				<div
					aria-hidden
					style={{
						width: 22,
						display: 'flex',
						flexDirection: 'column',
						justifyContent: 'space-between',
						fontSize: 9,
						color: '#9c9c9c',
						textAlign: 'right',
						fontVariantNumeric: 'tabular-nums',
					}}
				>
					{['+12', '+6', '0', '-5', '-10', '-15', '-20', '-30', '-40', '-60'].map((mark) => (
						<span key={mark} style={mark === '0' ? {color: '#fff', fontWeight: 700} : undefined}>
							{mark}
						</span>
					))}
				</div>
				<div style={{width: 32, position: 'relative', overflow: 'hidden', flex: 'none'}}>
					<div
						aria-hidden
						style={{
							position: 'absolute',
							left: '50%',
							top: 0,
							bottom: 0,
							width: 3,
							marginLeft: -1,
							background: '#141415',
							boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.07)',
						}}
					/>
					<input
						type="range"
						aria-label={`${track.name} フェーダー`}
						min={-60}
						max={12}
						step={fineStep ? 0.1 : 1}
						value={track.faderDb}
						onChange={(event) => set({faderDb: Number(event.target.value)})}
						onClick={(event) => resetOnAlt(event, {faderDb: 0})}
						className="studio2-fader"
						style={{
							position: 'absolute',
							width: 150,
							left: -59,
							top: 74,
							transform: 'rotate(-90deg)',
						}}
						data-flx={`voice.studio2.strip.${track.id}.fader`}
					/>
				</div>
				<div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2}}>
					<span
						aria-hidden
						style={{width: 8, height: 8, borderRadius: 2, background: peakDb >= 0 ? '#e5392e' : '#1b1b1d', flex: 'none'}}
					/>
					<div
						role="meter"
						aria-label={`${track.name} メーター`}
						aria-valuemin={-60}
						aria-valuemax={0}
						aria-valuenow={Math.max(-60, Math.min(0, peakDb))}
						style={{
							width: 9,
							flex: 1,
							background: 'linear-gradient(180deg,#e5392e 0 1%,#f5c518 1% 10%,#35c759 10% 100%)',
							border: '1px solid #141415',
							borderRadius: 0,
							position: 'relative',
							overflow: 'hidden',
						}}
						data-flx={`voice.studio2.strip.${track.id}.meter`}
					>
						<div
							style={{
								position: 'absolute',
								left: 0,
								right: 0,
								top: 0,
								height: `${Math.min(100, Math.max(0, (-peakDb / 60) * 100))}%`,
								background: '#1b1b1d',
							}}
						/>
						<div
							aria-hidden
							style={{
								position: 'absolute',
								inset: 0,
								background:
									'repeating-linear-gradient(to top, transparent 0 5px, rgba(0,0,0,0.55) 5px 6px)',
							}}
						/>
					</div>
				</div>
				<div
					aria-hidden
					style={{
						width: 22,
						display: 'flex',
						flexDirection: 'column',
						justifyContent: 'space-between',
						fontSize: 9,
						color: '#9c9c9c',
						fontVariantNumeric: 'tabular-nums',
					}}
				>
					{['0', '-6', '-12', '-18', '-24', '-30', '-40', '-50', '-60'].map((mark) => (
						<span key={mark} style={mark === '-6' ? {color: '#f5c518'} : mark === '0' ? {color: '#fff', fontWeight: 700} : undefined}>
							{mark}
						</span>
					))}
				</div>
			</div>

			{/* Readout (reference 28px) */}
			<div
				style={{height: 28, padding: '3px 0', boxSizing: 'border-box', display: 'flex', gap: 4, alignItems: 'center', justifyContent: 'center'}}
			>
				<span
					style={{
						...wellStyle,
						width: 56,
						height: 22,
						lineHeight: '22px',
						padding: '0 4px',
						textAlign: 'center',
						fontWeight: 700,
						fontVariantNumeric: 'tabular-nums',
					}}
				>
					{track.faderDb.toFixed(1)}
				</span>
				<span style={{color: '#9c9c9c'}}>dB</span>
			</div>

			{/* OUT PRE: spec requires output preamp after fader, before mute
			    (reference has none; spec wins, kept in signal order). */}
			<div
				style={{display: 'flex', alignItems: 'center', gap: 6, height: 32}}
				data-flx={`voice.studio2.strip.${track.id}.output-preamp`}
			>
				<span style={labelStyle}>OUT PRE</span>
				<Knob
					label={`${track.name} 出力プリアンプ`}
					value={track.outputPreampPercent}
					min={0}
					max={200}
					step={fineStep ? 1 : 5}
					resetValue={100}
					onChange={(v) => set({outputPreampPercent: v})}
				/>
				<span style={{fontVariantNumeric: 'tabular-nums'}}>{track.outputPreampPercent}%</span>
			</div>

			{/* State buttons: OFF / S (Ctrl=SoloSafe) / M / I monitor */}
			<div
				style={{display: 'flex', gap: 3, height: 26, paddingTop: 3, boxSizing: 'border-box'}}
				data-flx={`voice.studio2.strip.${track.id}.mute-solo`}
			>
				<button
					type="button"
					aria-label={`${track.name} トラックオフ`}
					aria-pressed={track.off === true}
					title="トラックオフ（無効化）: 音声停止、設定保持。ミュートとは別"
					onClick={() => set({off: !track.off})}
					className={track.off ? 'offActive' : undefined}
					style={track.off ? {...stateButton(true, '#555558', '#fff'), width: 30} : {...stateButton(false, '#555558', '#fff'), width: 30}}
					data-flx={`voice.studio2.strip.${track.id}.track-off`}
				>
					OFF
				</button>
				<button
					type="button"
					aria-label={`${track.name} ソロ（CtrlでSoloSafe）`}
					aria-pressed={track.soloed}
					disabled={isMaster}
					onClick={(event) => {
						if (event.ctrlKey || event.metaKey) set({soloSafe: !track.soloSafe});
						else set({soloed: !track.soloed});
					}}
					className={track.soloSafe ? 'safeActive' : undefined}
					style={{
						...stateButton(track.soloed, '#f5c518', '#161616'),
						opacity: isMaster ? 0.35 : 1,
						boxShadow: track.soloSafe ? 'inset 0 0 0 2px #4da3ff' : undefined,
					borderColor: track.soloed ? '#e8c832' : '#141415',
					}}
					data-flx={`voice.studio2.strip.${track.id}.solo`}
				>
					S
				</button>
				<button
					type="button"
					aria-label={`${track.name} ミュート`}
					aria-pressed={track.muted}
					onClick={() => set({muted: !track.muted})}
					style={stateButton(track.muted, '#e08a1e', '#161616')}
					data-flx={`voice.studio2.strip.${track.id}.mute`}
				>
					M
				</button>
				<button
					type="button"
					aria-label={`${track.name} 入力モニター`}
					aria-pressed={track.monitor === true}
					onClick={() => set({monitor: !track.monitor})}
					style={stateButton(track.monitor === true, '#35c759', '#0c2416')}
					data-flx={`voice.studio2.strip.${track.id}.monitor`}
				>
					I
				</button>
			</div>

			{/* Name plate: bottom full-bleed kind-color band (reference) */}
			<div
				style={{
					height: 24,
					margin: '4px -4px -4px',
					padding: '4px 3px',
					boxSizing: 'border-box',
					background: kindColor,
					color: isMaster ? '#fff' : '#101012',
					fontSize: 11,
					fontWeight: 700,
					lineHeight: '16px',
					textAlign: 'center',
					overflow: 'hidden',
					whiteSpace: 'nowrap',
					textOverflow: 'ellipsis',
				}}
				data-flx={`voice.studio2.strip.${track.id}.name`}
			>
				{track.name}
			</div>
		</div>
	);
};


// Visible plugin editors: parameters for the built-in inserts and the VST3
// slot. Values persist in the same single studio profile as the strips.
const PLUGIN_PARAMS: Record<string, Array<{id: string; label: string; min: number; max: number; def: number; unit: string}>> = {
	iEQ: [
		{id: 's1freq', label: 'セクション1 周波数', min: 20, max: 20000, def: 100, unit: 'Hz'},
		{id: 's1gain', label: 'セクション1 ゲイン', min: -24, max: 24, def: 0, unit: 'dB'},
		{id: 's2freq', label: 'セクション2 周波数', min: 20, max: 20000, def: 1000, unit: 'Hz'},
		{id: 's2gain', label: 'セクション2 ゲイン', min: -24, max: 24, def: 0, unit: 'dB'},
		{id: 's3freq', label: 'セクション3 周波数', min: 20, max: 20000, def: 8000, unit: 'Hz'},
		{id: 's3gain', label: 'セクション3 ゲイン', min: -24, max: 24, def: 0, unit: 'dB'},
	],
	iGATE: [
		{id: 'threshold', label: 'スレッショルド', min: -80, max: 0, def: -40, unit: 'dB'},
		{id: 'range', label: 'レンジ（-∞まで）', min: -100, max: 0, def: -100, unit: 'dB'},
		{id: 'attack', label: 'アタック', min: 1, max: 500, def: 10, unit: 'ms'},
		{id: 'release', label: 'リリース', min: 1, max: 2000, def: 200, unit: 'ms'},
	],
	iCOMP: [
		{id: 'threshold', label: 'スレッショルド', min: -60, max: 0, def: -18, unit: 'dB'},
		{id: 'ratio', label: 'レシオ', min: 1, max: 20, def: 3, unit: ':1'},
		{id: 'attack', label: 'アタック', min: 1, max: 500, def: 10, unit: 'ms'},
		{id: 'release', label: 'リリース', min: 1, max: 2000, def: 200, unit: 'ms'},
		{id: 'makeup', label: 'メイクアップゲイン', min: 0, max: 24, def: 0, unit: 'dB'},
	],
	iLIMIT: [
		{id: 'gain', label: 'ゲイン（-∞〜+48dB）', min: -60, max: 48, def: 0, unit: 'dB'},
		{id: 'ceiling', label: 'シーリング', min: -24, max: 0, def: -1, unit: 'dB'},
		{id: 'attack', label: 'アタック', min: 0.01, max: 100, def: 1, unit: 'ms'},
		{id: 'release', label: 'リリース', min: 1, max: 2000, def: 100, unit: 'ms'},
	],
};

const PluginEditor: React.FC<{tracks: Array<TrackState>}> = ({tracks}) => {
	const active = tracks.flatMap((track) =>
		track.inserts
			.map((slot, index) => ({track, slot, index}))
			.filter(({slot}) => slot.plugin !== 'なし'),
	);
	const [values, setValues] = useState<Record<string, number>>(() => {
		try {
			const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
			const parsed = raw ? (JSON.parse(raw) as {pluginParams?: Record<string, number>}) : {};
			return parsed.pluginParams ?? {};
		} catch {
			return {};
		}
	});
	const setValue = (key: string, value: number) => {
		setValues((prev) => {
			const next = {...prev, [key]: value};
			try {
				const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
				const profile = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
				profile.pluginParams = next;
				window.localStorage.setItem(STUDIO_PROFILE_STORAGE_KEY, JSON.stringify(profile));
			} catch {
				// in-memory only
			}
			return next;
		});
	};
	return (
		<div
			style={{minHeight: 120, background: '#2b2b2d', borderRadius: 4, padding: 10, color: '#d9d9d9', border: '1px solid rgba(255,255,255,0.14)', marginTop: 8}}
			data-flx="voice.studio2.plugin-editor"
		>
			<div style={{fontWeight: 700, marginBottom: 6}}>プラグイン編集（iEQ / iGATE / iCOMP / iLIMIT / VST3）</div>
			{active.length === 0 ? (
				<div style={{color: '#9c9c9c', fontSize: 12}}>
					インサートにプラグインを選ぶと、ここに編集画面が表示されます。VST3 は WaveShell 内プラグインを個別列挙し、レイテンシを表示します。
				</div>
			) : (
				active.map(({track, slot, index}) => (
					<div key={`${track.id}-${index}`} style={{marginBottom: 10}} data-flx={`voice.studio2.plugin-editor.${track.id}.${index}`}>
						<div style={{fontWeight: 700, fontSize: 12}}>
							{track.name} インサート{index + 1}: {slot.plugin}
							{slot.bypassed ? '（バイパス中）' : ''}
							{slot.plugin === 'VST3' ? ' / レイテンシ: カタログ申告値を表示（下記VST3カタログ）' : ''}
						</div>
						<div style={{display: 'flex', gap: 8, alignItems: 'center', fontSize: 11, height: 22}}>
							<span style={{fontWeight: 800}}>IN</span>
							<span className="paramIoTrack" role="meter" aria-label="Input level" style={{flex: 'none', width: 52, height: 8, background: '#141416', border: '1px solid rgba(255,255,255,0.14)', overflow: 'hidden'}}>
								<span className="paramIoFill" style={{display: 'block', width: '100%', height: '100%', background: 'var(--status-online, #30d158)', transformOrigin: 'left center', transform: slot.bypassed || slot.inactive ? 'scaleX(0)' : 'scaleX(0.5)'}} />
							</span>
							<span style={{fontWeight: 800}}>OUT</span>
							<span className="paramIoTrack" role="meter" aria-label="Output level" style={{flex: 'none', width: 52, height: 8, background: '#141416', border: '1px solid rgba(255,255,255,0.14)', overflow: 'hidden'}}>
								<span className="paramIoFill" style={{display: 'block', width: '100%', height: '100%', background: 'var(--status-online, #30d158)', transformOrigin: 'left center', transform: slot.bypassed || slot.inactive ? 'scaleX(0)' : 'scaleX(0.5)'}} />
							</span>
							<span style={{fontWeight: 800}}>GR</span>
							<span className="paramGrTrack" role="meter" aria-label="Gain reduction" style={{flex: 1, minWidth: 64, height: 10, background: '#141416', border: '1px solid rgba(255,255,255,0.14)', overflow: 'hidden'}}>
								<span className="paramGrFill" style={{display: 'block', width: '100%', height: '100%', background: '#e8a13a', transformOrigin: 'left center', transform: 'scaleX(0)'}} />
							</span>
							<button type="button" aria-pressed={!slot.bypassed}
								className={!slot.bypassed ? 'miniToggle miniToggleActive' : 'miniToggle'}
								style={!slot.bypassed
									? {minHeight: 22, borderRadius: 2, background: '#274b73', border: '1px solid #4da3ff', color: '#d6e8ff', cursor: 'pointer'}
									: {minHeight: 22, borderRadius: 2, background: '#3a3a3d', border: '1px solid #141415', color: '#bdbdbd', cursor: 'pointer'}}
								data-flx={`voice.studio2.plugin-editor.${track.id}.${index}.active`}>
								有効
							</button>
						</div>
						{(PLUGIN_PARAMS[slot.plugin] ?? []).map((param) => {
							const key = `${track.id}.${index}.${slot.plugin}.${param.id}`;
							const value = values[key] ?? param.def;
							return (
								<label key={param.id} style={{display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, height: 26}}>
									<span style={{width: 180}}>{param.label}</span>
									<input
										type="range"
										min={param.min}
										max={param.max}
										step={param.max - param.min > 100 ? 1 : 0.01}
										value={value}
										onChange={(event) => setValue(key, Number(event.target.value))}
										style={{flex: 1}}
										aria-label={`${slot.plugin} ${param.label}`}
									/>
									<span style={{width: 90, textAlign: 'right'}}>
										{value.toFixed(2).slice(0, 6)} {param.unit}
									</span>
								</label>
							);
						})}
					</div>
				))
			)}
		</div>
	);
};

// Live PTT indicator: right Ctrl (ControlRight) press/release is shown here
// and a generated tone sounds on press and release (no audio file).
const PttIndicator: React.FC = () => {
	const [pressed, setPressed] = useState(false);
	useEffect(() => {
		const tone = (freq: number) => {
			try {
				const ctx = new window.AudioContext();
				const osc = ctx.createOscillator();
				const gain = ctx.createGain();
				osc.frequency.value = freq;
				gain.gain.value = 0.05;
				osc.connect(gain).connect(ctx.destination);
				osc.start();
				osc.stop(ctx.currentTime + 0.08);
				osc.onended = () => void ctx.close();
			} catch {
				// tone is best-effort
			}
		};
		const down = (event: KeyboardEvent) => {
			if (event.code === 'ControlRight' && !event.repeat) {
				setPressed(true);
				tone(880);
			}
		};
		const up = (event: KeyboardEvent) => {
			if (event.code === 'ControlRight') {
				setPressed(false);
				tone(660);
			}
		};
		window.addEventListener('keydown', down);
		window.addEventListener('keyup', up);
		return () => {
			window.removeEventListener('keydown', down);
			window.removeEventListener('keyup', up);
		};
	}, []);
	return (
		<span
			style={{
				display: 'inline-block',
				minWidth: 150,
				height: 22,
				lineHeight: '22px',
				textAlign: 'center',
				borderRadius: 2,
				fontWeight: 700,
				background: pressed ? '#35c759' : '#3a3a3d',
				color: pressed ? '#0c2416' : '#d9d9d9',
				border: '1px solid #141415',
			}}
			data-flx="voice.studio2.ptt-indicator"
		>
			PTT 右Ctrl: {pressed ? '送信中' : '待機'}
		</span>
	);
};

export const StudioPanel: React.FC = () => {
	const [tracks, setTracks] = useState<Array<TrackState>>(loadTracks);
	const [engineOn, setEngineOn] = useState(() => studioEngine.running);
	const [peaks, setPeaks] = useState<Record<string, number>>({});
	const tracksRef = useRef(tracks);
	tracksRef.current = tracks;
	useEffect(() => {
		// 通話中publishグラフへも即時反映する(画面のチェーン=実際の信号)。
		studioEngine.applyConfigs(tracksRef.current);
	}, [tracks]);
	useEffect(() => {
		const timer = window.setInterval(() => {
			setEngineOn(studioEngine.running);
			if (!studioEngine.running) return;
			const next: Record<string, number> = {};
			for (const t of tracksRef.current) next[t.id] = studioEngine.peakDbfs(t.id);
			setPeaks(next);
		}, 100);
		return () => window.clearInterval(timer);
	}, []);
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
			<style>{`
.studio2-fader{-webkit-appearance:none;appearance:none;background:transparent;height:26px}
.studio2-fader::-webkit-slider-runnable-track{background:transparent}
.studio2-fader::-webkit-slider-thumb{-webkit-appearance:none;width:18px;height:26px;border-radius:2px;background:#4b4b4e;border:1px solid #101011;box-shadow:inset 0 12px 0 -11px #f2f2f2;cursor:grab}
.studio2-fader:hover::-webkit-slider-thumb{background:#5a5a5e}
.studio2-fader:active::-webkit-slider-thumb{background:#6a6a6e;outline:1px solid #d9d9d9}
.studio2-fader::-moz-range-track{background:transparent}
.studio2-fader::-moz-range-thumb{width:18px;height:26px;border-radius:2px;background:#4b4b4e;border:1px solid #101011;cursor:grab}
.studio2-fader:hover::-moz-range-thumb{background:#5a5a5e}
.studio2-fader:active::-moz-range-thumb{background:#6a6a6e}
.studio2-slot-empty:hover{background:#222224 !important}
.studio2-slot:hover{background:#454548 !important}
.studio2-slot.slotInactive{color:#767676;background:#2a2a2c;font-style:italic}
.miniToggle{min-height:22px;border-radius:2px;background:#3a3a3d}
.miniToggleActive{background:#274b73;border-color:#4da3ff;color:#d6e8ff}
.safeActive{box-shadow:inset 0 0 0 2px #4da3ff}
.offActive{background:#555558;border-color:#777;color:#fff}
.paramIoTrack{background:#141416}
.paramGrFill{background:#e8a13a}
[data-flx="voice.studio2.panel"]{--mixer-ok:var(--status-online,#30d158);--mixer-warn:var(--status-idle,#ffb340);--mixer-danger:var(--status-danger,#ff453a);--mixer-accent:var(--brand-primary,#5865f2);--mixer-surface:var(--background-primary,#121214);--mixer-surface-deep:var(--background-primary,#17181c)}
[data-kind="daw"] [data-flx$=".name"]{background:#9b6dd6}
`}</style>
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
				<div style={{display: 'flex', gap: 8, alignItems: 'center'}}>
					<PttIndicator data-flx="voice.studio2.panel.ptt" />
					<span>PTT: <strong>右Ctrl</strong>（ControlRight）初期割当。他のショートカットは初期割当なし。</span>
					<button type="button" data-flx="voice.studio2.engine-toggle" onClick={() => {
						if (engineOn) { studioEngine.stop(); setEngineOn(false); setPeaks({}); }
						else void studioEngine.start(tracksRef.current).then(() => setEngineOn(true));
					}}>{engineOn ? 'エンジン停止' : 'エンジン開始（マイク→Master OUT）'}</button>
					<button type="button" data-flx="voice.studio2.app-audio" disabled={!engineOn} onClick={() => void studioEngine.connectAppAudio()}>追加入力へアプリ音声を接続</button>
					<span>{engineOn ? (studioEngine.mode === 'publish' ? 'エンジン稼働中: Master OUTを送信中' : 'エンジン稼働中: プレビュー') : 'エンジン停止中（直接マイク送信）'}</span>
				</div>
				<div style={{color: '#9c9c9c', fontSize: 12}}>
					48kHz ステレオ / 送信は Master OUT のみ / Alt+クリックでリセット、Shift で微調整
				</div>
			</div>
			<div
				style={{
					display: 'flex',
					gap: 0,
					overflowX: 'auto',
					background: '#262628',
					borderRadius: 0,
					padding: 0,
					boxSizing: 'border-box',
					scrollbarGutter: 'stable',
				}}
				data-flx="voice.studio2.panel.strips"
			>
				{tracks.map((track) => (
					<TrackStrip
						peakDb={peaks[track.id] ?? -Infinity}
						key={track.id}
						track={track}
						fineStep={fineStep}
						onChange={(next) => setTracks((prev) => prev.map((t) => (t.id === next.id ? next : t)))}
						data-flx={`voice.studio2.panel.strip.${track.id}`}
					/>
				))}
			</div>
			<PluginEditor tracks={tracks} data-flx="voice.studio2.panel.plugin-editor" />
		</div>
	);
};

export default StudioPanel;
