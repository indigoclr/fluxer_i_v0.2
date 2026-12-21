// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import * as VoiceSettingsCommands from '@app/features/voice/commands/VoiceSettingsCommands';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {
	emptySendSlot,
	emptySends,
	METER_INTERVAL_MS,
	normalizeSends,
	resolveMicPreampPercent,
	stripMicPreampForSave,
	updatePeakHold,
	STUDIO_PROFILE_STORAGE_KEY,
	studioEngine,
	type SendSlotConfig,
} from './engine';

// Studio mixer panel (audio settings). Self-contained UI: state lives in a
// single localStorage profile shared with the Discord settings tab and the
// debug log section. The mixer graph runs inside the base voice input
// AudioContext (AF1): during a call its Master OUT is the published track,
// outside a call the same context lease drives a preview. This panel only
// controls that graph; it never creates a second context or capture.
// PT grammar (PT_Design reference only; dummy ui-mock3 is primary):
// fixed INSERTS->SENDS(A-E)->I/O->pan->fader/meter->name order,
// Master pinned right, Alt reset, Shift fine, dB readout.
// Layout occupancy is fixed: strips, meter wells and the
// status line keep their size whether or not a status message is present, so
// the settings page never shifts or loses its scroll position.

export {STUDIO_PROFILE_STORAGE_KEY};

const INSERT_OPTIONS = ['なし', 'iEQ', 'iGATE', 'iCOMP', 'iLIMIT', 'VST3'] as const;
type InsertOption = (typeof INSERT_OPTIONS)[number];

interface InsertSlot {
	// Built-in name, 'なし', or 'VST3:<実プラグイン名>' from the VST3 scan.
	plugin: string;
	bypassed: boolean;
	inactive?: boolean;
	// VST3 bundle path + class ID (WaveShell inner plugins resolve by
	// class ID) and the plugin's saved component/controller state.
	vstPath?: string;
	vstClassId?: string;
	vstState?: {componentState: string | null; controllerState: string | null};
}

interface VstCatalogEntry {
	name: string;
	path: string;
	classId: string;
	subCategories?: string;
	vendor?: string;
	shellName?: string;
	error?: string;
}

interface TrackState {
	id: string;
	name: string;
	kind: 'fixed-mono' | 'extra-stereo' | 'bus' | 'master';
	inputSource: string;
	outputDest: string;
	inserts: Array<InsertSlot>;
	// PT send bank A-E (dest/level/pan/pre-post/mute per slot, engine shape).
	sends: Array<SendSlotConfig>;
	pan: number; // -50 (L) .. 50 (R), 0 = center
	faderDb: number; // -60 .. +12, 0 = unity
	inputPreampPercent: number; // 0 .. 200 (no output preamp: removed)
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
		sends: emptySends(),
		pan: 0,
		faderDb: 0,
		inputPreampPercent: 100,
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
		sends: emptySends(),
		pan: 0,
		faderDb: 0,
		inputPreampPercent: 100,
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
		sends: emptySends(),
		pan: 0,
		faderDb: 0,
		inputPreampPercent: 100,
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
		sends: emptySends(),
		pan: 0,
		faderDb: 0,
		inputPreampPercent: 100,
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
	'fixed-mono': ['マイク（モノラル）'],
	'extra-stereo': ['アプリ音声（ステレオ）'],
	bus: ['センド受信'],
	master: ['ミックスバス'],
};

// Real device list for the IN selector: enumerateDevices audioinput and
// (for the extra stereo track) audiooutput, refreshed on devicechange.
// Labels need a prior mic grant; unlabeled devices still list by kind.
interface AudioDeviceOption {value: string; label: string; kind: string}
let deviceCache: Array<AudioDeviceOption> = [];
const deviceListeners = new Set<() => void>();
async function refreshAudioDevices(): Promise<void> {
	try {
		const devices = await navigator.mediaDevices.enumerateDevices();
		deviceCache = devices
			.filter((d) => d.kind === 'audioinput' || d.kind === 'audiooutput')
			.map((d, i) => ({
				kind: d.kind,
				value: `device:${d.kind}:${d.deviceId}`,
				label: d.label || `${d.kind === 'audioinput' ? '入力' : '出力'}デバイス ${i + 1}`,
			}));
	} catch {
		deviceCache = [];
	}
	for (const l of deviceListeners) l();
}
function useAudioDevices(): Array<AudioDeviceOption> {
	const [, setTick] = useState(0);
	useEffect(() => {
		const l = () => setTick((t) => t + 1);
		deviceListeners.add(l);
		void refreshAudioDevices();
		navigator.mediaDevices?.addEventListener?.('devicechange', refreshAudioDevices);
		return () => {
			deviceListeners.delete(l);
			navigator.mediaDevices?.removeEventListener?.('devicechange', refreshAudioDevices);
		};
	}, []);
	return deviceCache;
}

// VST3 catalog from the desktop scan (standard VST3 folders). Empty on web.
let vstCache: Array<VstCatalogEntry> | null = null;
async function loadVst3Catalog(): Promise<Array<VstCatalogEntry>> {
	if (vstCache) return vstCache;
	try {
		vstCache = (await getElectronAPI()?.scanVst3Plugins?.()) ?? [];
	} catch {
		vstCache = [];
	}
	return vstCache;
}
const OUTPUT_DESTS: Record<TrackState['kind'], Array<string>> = {
	'fixed-mono': ['Master', 'Bus'],
	'extra-stereo': ['Master', 'Bus'],
	bus: ['Master'],
	master: ['Master OUT'],
};

function loadTracks(): Array<TrackState> {
	const withMicPreamp = (tracks: Array<TrackState>): Array<TrackState> =>
		tracks.map((t) => ({
			...t,
			inputPreampPercent: resolveMicPreampPercent(t.kind, t.inputPreampPercent, VoiceSettings.getInputVolume()),
		}));
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		if (!raw) return withMicPreamp(defaultTracks());
		const parsed = JSON.parse(raw) as {tracks?: unknown};
		if (!Array.isArray(parsed.tracks)) return withMicPreamp(defaultTracks());
		const defaults = defaultTracks();
		return defaults.map((fallback) => {
			const saved = (parsed.tracks as Array<Partial<TrackState>>).find((t) => t.id === fallback.id);
			if (!saved) return fallback;
			const savedClean = Object.fromEntries(
				Object.entries(saved).filter(([key]) => key in fallback),
			) as Partial<TrackState>;
			return {
				...fallback,
				...savedClean,
				id: fallback.id,
				kind: fallback.kind,
				inputPreampPercent: resolveMicPreampPercent(fallback.kind, saved.inputPreampPercent, VoiceSettings.getInputVolume()),
				inserts: emptyInserts().map((slot, i) => ({...slot, ...(saved.inserts?.[i] ?? {})})),
				// Legacy single-send keys (sendToBusDb/sendBypassBus) migrate
				// to slot A inside normalizeSends; the current-shape filter
				// above drops the old keys from the saved profile.
				sends: normalizeSends(saved.sends, saved as {sendToBusDb?: unknown; sendBypassBus?: unknown}),
			};
		});
	} catch {
		return withMicPreamp(defaultTracks());
	}
}

function saveTracks(tracks: Array<TrackState>): void {
	try {
		const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
		const profile = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
		profile.tracks = stripMicPreampForSave(tracks);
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
	position: isMaster ? 'sticky' : undefined,
	right: isMaster ? 0 : undefined,
	zIndex: isMaster ? 2 : undefined,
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
					const delta = ((startY - e.clientY) / 120) * (max - min) * (e.shiftKey ? 0.1 : 1);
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

interface StereoPeak {
	left: number;
	right: number;
}

interface TrackStripProps {
	peak?: StereoPeak;
	peakHold?: StereoPeak;
	onClearPeakHold?: () => void;
	onClearAllPeakHolds?: () => void;
	track: TrackState;
	fineStep: boolean;
	onChange: (next: TrackState) => void;
}

const TrackStrip: React.FC<TrackStripProps> = ({
	track,
	fineStep,
	onChange,
	peak = {left: -Infinity, right: -Infinity},
	peakHold = {left: -Infinity, right: -Infinity},
	onClearPeakHold,
	onClearAllPeakHolds,
}) => {
	const peakDb = Math.max(peak.left, peak.right);
	const isStereo = track.kind !== 'fixed-mono';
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
	const [insertMenu, setInsertMenu] = useState<number | null>(null);
	const [pluginPopup, setPluginPopup] = useState<number | null>(null);
	const [vstCatalog, setVstCatalog] = useState<Array<VstCatalogEntry>>([]);
	const audioDevices = useAudioDevices();
	const [sendMenu, setSendMenu] = useState<number | null>(null);
	const [sendWindow, setSendWindow] = useState<number | null>(null);
	const setSend = (index: number, patch: Partial<SendSlotConfig>) =>
		set({sends: track.sends.map((slot, i) => (i === index ? {...slot, ...patch} : slot))});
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
						LATENCY {track.inserts.reduce((sum, sl, i) => sum + (!sl.bypassed && !sl.inactive && sl.plugin.startsWith('VST3') ? (studioEngine.vstInsertStatus(track.id, i)?.latencyMs ?? 0) : 0), 0).toFixed(1)}ms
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
				style={{...sectionStyle, height: 212}}
				aria-label={`${track.name} インサート`}
				data-flx={`voice.studio2.strip.${track.id}.inserts`}
			>
				<div style={{...labelStyle, height: 14, lineHeight: '14px'}}>INSERTS</div>
				{track.inserts.map((slot, index) => (
					<div
						key={index}
						draggable
						onDragStart={(event) => {
							// Alt-drag copies the slot, plain drag reorders (PT grammar)
							event.dataTransfer.setData('text/plain', JSON.stringify({from: index, copy: event.altKey}));
							event.dataTransfer.effectAllowed = event.altKey ? 'copy' : 'move';
						}}
						onDragOver={(event) => event.preventDefault()}
						onDrop={(event) => {
							event.preventDefault();
							try {
								const data = JSON.parse(event.dataTransfer.getData('text/plain')) as {from: number; copy: boolean};
								if (data.from === index) return;
								const inserts = [...track.inserts];
								if (data.copy || event.altKey) inserts[index] = {...inserts[data.from]};
								else { const [moved] = inserts.splice(data.from, 1); inserts.splice(index, 0, moved); }
								set({inserts});
							} catch {}
						}}
						style={{display: 'flex', gap: 2, marginTop: 1, alignItems: 'center', position: 'relative'}}
						data-flx={`voice.studio2.strip.${track.id}.insert-row-${index}`}
					>
						<span style={{width: 10, color: '#8f8f8f', fontSize: 10, flex: 'none'}}>
							{String.fromCharCode(65 + index)}
						</span>
						<button
							type="button"
							className={slot.inactive ? 'studio2-slot slotInactive' : slot.plugin === 'なし' ? 'studio2-slot studio2-slot-empty' : 'studio2-slot'}
							aria-label={`${track.name} インサート ${index + 1}`}
							aria-haspopup="menu"
							aria-expanded={insertMenu === index}
							onClick={(event) => {
										if (slot.plugin !== 'なし' && !event.altKey) setPluginPopup(index);
										else {
											setInsertMenu(insertMenu === index ? null : index);
											void loadVst3Catalog().then(setVstCatalog);
										}
									}}
							style={{
								...selectStyle,
								flex: 1,
								height: 18,
								fontSize: 10,
								padding: '0 4px',
								textAlign: 'left',
								cursor: 'pointer',
								background: slot.inactive ? '#2a2a2c' : slot.bypassed ? '#323234' : slot.plugin === 'なし' ? '#1b1b1d' : '#3a3a3d',
								color: slot.inactive ? '#767676' : slot.bypassed ? '#8a8a8a' : slot.plugin === 'なし' ? '#6f6f6f' : '#e2e2e2',
								fontStyle: slot.inactive ? 'italic' : 'normal',
							}}
							data-flx={`voice.studio2.strip.${track.id}.insert-${index}`}
						>
							{slot.plugin === 'なし' ? '—' : slot.plugin}
						</button>
						{insertMenu === index && (
							<div role="menu" aria-label={`${track.name} インサート ${index + 1} メニュー`} style={{position: 'absolute', left: 12, top: 19, zIndex: 50, minWidth: 140, padding: 4, borderRadius: 4, background: '#1e1e20', border: '1px solid #141415', boxShadow: '0 8px 24px rgba(0,0,0,0.5)'}} data-flx={`voice.studio2.strip.${track.id}.insert-menu-${index}`}>
								{INSERT_OPTIONS.map((option) => (
									<button key={option} type="button" role="menuitem" aria-pressed={slot.plugin === option}
										onClick={() => { set({inserts: track.inserts.map((sl, i) => i === index ? {...sl, plugin: option, vstPath: undefined, vstClassId: undefined, vstState: undefined} : sl)}); setInsertMenu(null); }}
										style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: slot.plugin === option ? '#3a3a3d' : 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>
										{option === 'なし' ? 'No Insert（解除）' : option}
									</button>
								))}
								<div style={{borderTop: '1px solid #333', padding: '4px 8px', color: '#9c9c9c', fontSize: 10}}>VST3（インストール済み）</div>
								{vstCatalog.length === 0 ? (
									<div style={{padding: '4px 8px', color: '#767676', fontSize: 11}}>VST3が見つかりません（標準フォルダを走査）</div>
								) : (
									vstCatalog.map((vst) => (
										<button key={`${vst.path}:${vst.classId}`} type="button" role="menuitem" disabled={!vst.classId} title={vst.error ?? `${vst.shellName ? `${vst.shellName} / ` : ''}${vst.path}`} aria-pressed={slot.vstClassId === vst.classId && slot.vstPath === vst.path}
											onClick={() => { set({inserts: track.inserts.map((sl, i) => i === index ? {...sl, plugin: `VST3:${vst.name}`, vstPath: vst.path, vstClassId: vst.classId, vstState: undefined} : sl)}); setInsertMenu(null); setPluginPopup(index); }}
											style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: slot.vstClassId === vst.classId && slot.vstPath === vst.path ? '#3a3a3d' : 'transparent', color: vst.classId ? '#e2e2e2' : '#8a8a8a', fontSize: 11, cursor: vst.classId ? 'pointer' : 'default'}}>
											{vst.name}{vst.shellName ? `（${vst.shellName}）` : ''}{vst.error ? ` — ${vst.error}` : ''}
										</button>
									))
								)}
								{slot.plugin !== 'なし' && (
									<button type="button" role="menuitem" onClick={() => { setInsertMenu(null); setPluginPopup(index); }}
										style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderTop: '1px solid #333', borderRadius: 2, background: 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>
										編集を開く（ポップアップ）
									</button>
								)}
								<button type="button" role="menuitem" aria-pressed={slot.bypassed}
									onClick={() => { set({inserts: track.inserts.map((sl, i) => i === index ? {...sl, bypassed: !sl.bypassed} : sl)}); setInsertMenu(null); }}
									style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderTop: '1px solid #333', borderRadius: 2, background: 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>
									バイパス{slot.bypassed ? '解除' : ''}
								</button>
								<button type="button" role="menuitem" aria-pressed={slot.inactive === true}
									onClick={() => { set({inserts: track.inserts.map((sl, i) => i === index ? {...sl, inactive: !sl.inactive} : sl)}); setInsertMenu(null); }}
									style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>
									無効化{slot.inactive ? '解除' : ''}
								</button>
							</div>
						)}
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

			{/* Sends A-E, PT grammar: empty slot click opens the assignment
			    menu; assigned name click opens the send window (level / pan /
			    pre-post / mute); Ctrl/Cmd-click toggles send mute; right-click
			    or Alt-click reopens the assignment menu (No Send first).
			    New sends start silent (-60 dB) with the fader shown inline.
			    Bus/Master strips cannot take sends (self-feedback guard). */}
			<div
				style={{...sectionStyle, height: 212}}
				aria-label={`${track.name} センド`}
				data-flx={`voice.studio2.strip.${track.id}.sends`}
			>
				<div style={{...labelStyle, height: 14, lineHeight: '14px'}}>SENDS</div>
				{isMaster ? (
					<div style={{...wellStyle, color: '#9c9c9c', height: 18, lineHeight: '18px', padding: '0 4px'}}>
						Master OUT のみ
					</div>
				) : track.kind === 'bus' ? (
					<>
						{['A', 'B', 'C', 'D', 'E'].map((letter) => (
							<div key={letter} aria-hidden title="Bus自身へはセンド割当不可（自己帰還防止）" style={{display: 'flex', gap: 2, alignItems: 'center', height: 18, marginTop: 1, padding: '0 4px', borderRadius: 2, background: '#1b1b1d', color: '#6f6f6f', fontSize: 10}} data-flx={`voice.studio2.strip.${track.id}.send-empty-well-${letter.toLowerCase()}`}>
								<span style={{width: 10, color: '#8f8f8f'}}>{letter}</span>
								<span>—</span>
							</div>
						))}
					</>
				) : (
					track.sends.map((slot, index) => {
						const letter = String.fromCharCode(65 + index);
						const assigned = slot.dest === 'bus';
						return (
							<div key={letter} style={{marginTop: 1, position: 'relative'}}>
								<button
									type="button"
									aria-haspopup={assigned ? 'dialog' : 'menu'}
									aria-expanded={assigned ? sendWindow === index : sendMenu === index}
									aria-label={assigned ? `${track.name} センド ${letter} Bus ${formatDb(slot.levelDb)} ${slot.preFader ? 'pre' : 'post'}${slot.muted ? ' ミュート中' : ''}（クリックでセンドウィンドウ、Ctrl+クリックでミュート切替、右クリックで割当メニュー）` : `${track.name} センド ${letter} 空き（クリックで割当メニュー）`}
									title={assigned ? 'クリック: センドウィンドウ / Ctrl+クリック: ミュート切替 / 右クリック・Alt+クリック: 割当メニュー' : 'クリック: 割当メニュー'}
									onClick={(event) => {
										if (assigned && (event.ctrlKey || event.metaKey)) {
											setSend(index, {muted: !slot.muted});
										} else if (assigned && event.altKey) {
											setSendMenu(sendMenu === index ? null : index);
										} else if (assigned) {
											setSendWindow(index);
										} else {
											setSendMenu(sendMenu === index ? null : index);
										}
									}}
									onContextMenu={(event) => {
										event.preventDefault();
										setSendMenu(index);
									}}
									style={{
										display: 'flex',
										gap: 2,
										alignItems: 'center',
										width: '100%',
										height: 18,
										padding: '0 4px',
										border: 'none',
										borderRadius: 2,
										boxSizing: 'border-box',
										background: assigned && !slot.muted ? '#3a3a3d' : '#1b1b1d',
										color: assigned && !slot.muted ? '#e2e2e2' : '#6f6f6f',
										cursor: 'pointer',
										fontSize: 10,
										textAlign: 'left',
									}}
									data-flx={assigned ? `voice.studio2.strip.${track.id}.send-slot-${letter.toLowerCase()}` : `voice.studio2.strip.${track.id}.send-empty-well-${letter.toLowerCase()}`}
								>
									<span style={{width: 10, color: '#8f8f8f', flex: 'none'}}>{letter}</span>
									{assigned ? (
										<>
											<span style={{flex: 1, overflow: 'hidden', whiteSpace: 'nowrap'}}>Bus</span>
											<span style={{fontVariantNumeric: 'tabular-nums', flex: 'none'}}>{formatDb(slot.levelDb)}</span>
											<span style={{flex: 'none', color: slot.preFader ? '#f5c518' : '#8f8f8f'}}>{slot.preFader ? 'pre' : 'post'}</span>
											{slot.muted ? (
												<span aria-hidden style={{flex: 'none', background: '#e08a1e', color: '#161616', borderRadius: 2, padding: '0 3px', fontWeight: 700}}>M</span>
											) : null}
										</>
									) : (
										<span>—</span>
									)}
								</button>
								{sendMenu === index && (
									<div role="menu" aria-label={`${track.name} センド ${letter} 割当メニュー`} onKeyDown={(event) => { if (event.key === 'Escape') setSendMenu(null); }} style={{position: 'absolute', left: 12, top: 19, zIndex: 50, minWidth: 150, padding: 4, borderRadius: 4, background: '#1e1e20', border: '1px solid #141415', boxShadow: '0 8px 24px rgba(0,0,0,0.5)'}} data-flx={`voice.studio2.strip.${track.id}.send-menu-${letter.toLowerCase()}`}>
										{assigned && (
											<button type="button" role="menuitem" onClick={() => { set({sends: track.sends.map((sl, i) => (i === index ? emptySendSlot() : sl))}); setSendMenu(null); }} style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>No Send（解除）</button>
										)}
										<button type="button" role="menuitem" aria-pressed={assigned} onClick={() => { if (!assigned) setSend(index, {dest: 'bus', levelDb: -60, pan: 0, preFader: false, muted: false}); setSendMenu(null); }} style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: assigned ? '#3a3a3d' : 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>{assigned ? '✓ ' : ''}Bus</button>
									</div>
								)}
								{assigned && (
									<input
										type="range"
										aria-label={`${track.name} センド ${letter} Bus レベル`}
										aria-valuetext={formatDb(slot.levelDb)}
										min={-60}
										max={12}
										step={fineStep ? 0.1 : 1}
										value={slot.levelDb}
										onChange={(event) => setSend(index, {levelDb: Number(event.target.value)})}
										onClick={(event) => { if (event.altKey) { event.preventDefault(); setSend(index, {levelDb: -60}); } }}
										title="Alt+クリックでリセット（-∞）、Shiftで微調整"
										style={{width: '100%', height: 14, margin: 0}}
										data-flx={`voice.studio2.strip.${track.id}.send-fader-${letter.toLowerCase()}`}
									/>
								)}
							</div>
						);
					})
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
						onChange={(event) => {
							set({inputSource: event.target.value});
							void studioEngine.connectInputDevice(track.kind, event.target.value).catch(() => {});
						}}
						data-flx={`voice.studio2.strip.${track.id}.input`}
					>
						{INPUT_SOURCES[track.kind].map((source) => (
							<option key={source} value={source}>
								{source}
							</option>
						))}
						{(track.kind === 'fixed-mono' || track.kind === 'extra-stereo') && (
							<optgroup label="入力デバイス">
								{audioDevices.filter((d) => d.kind === 'audioinput').map((d) => (
									<option key={d.value} value={d.value}>{d.label}</option>
								))}
							</optgroup>
						)}
						{track.kind === 'extra-stereo' && (
							<optgroup label="出力デバイス（ループバック）">
								{audioDevices.filter((d) => d.kind === 'audiooutput').map((d) => (
									<option key={d.value} value={d.value}>{d.label}</option>
								))}
							</optgroup>
						)}
						{track.inputSource.startsWith('device:') && !audioDevices.some((d) => d.value === track.inputSource) && (
							<option value={track.inputSource}>保存済みデバイス（未検出）</option>
						)}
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

			{/* Pan: dualPan (L/R knobs) for stereo/bus/master, single knob for fixed mono */}
			<div
				style={{...sectionStyle, height: 40, display: 'flex', alignItems: 'center', gap: 6}}
				data-flx={`voice.studio2.strip.${track.id}.pan`}
			>
				{track.kind === 'extra-stereo' || track.kind === 'bus' || track.kind === 'master' ? (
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
						aria-valuetext={formatDb(track.faderDb)}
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
					{/* Stereo tracks meter L/R separately; fixed mono is one bar.
						{/* Stereo tracks meter L/R separately; fixed mono is one bar.
						    Pro Tools Peak Hold Infinite: held peak never decays,
						    click clears this strip, Alt+click clears all strips. */}
					<div
						style={{display: 'flex', gap: 1, flex: 1}}
						title="ピーク保持∞秒（クリックでこのトラック、Alt+クリックで全トラックをクリア）"
						onClick={(event) => (event.altKey ? onClearAllPeakHolds?.() : onClearPeakHold?.())}
						data-flx={`voice.studio2.strip.${track.id}.meter-bank`}
					>
						{(isStereo
							? [
									{side: 'left', label: 'L', value: peak.left, held: peakHold.left},
									{side: 'right', label: 'R', value: peak.right, held: peakHold.right},
								]
							: [{side: 'mono', label: 'M', value: peakDb, held: Math.max(peakHold.left, peakHold.right)}]
						).map((bar) => (
							<div
								key={bar.side}
								role="meter"
								aria-label={`${track.name} メーター ${bar.label}`}
								aria-valuemin={-60}
								aria-valuemax={0}
								aria-valuenow={Math.max(-60, Math.min(0, bar.value))}
								style={{
									width: isStereo ? 5 : 9,
									background: 'linear-gradient(180deg,#e5392e 0 1%,#f5c518 1% 10%,#35c759 10% 100%)',
									border: '1px solid #141415',
									borderRadius: 0,
									position: 'relative',
									overflow: 'hidden',
								}}
								data-flx={`voice.studio2.strip.${track.id}.meter-${bar.side}`}
							>
								<div
									style={{
										position: 'absolute',
										left: 0,
										right: 0,
										top: 0,
										height: `${Math.min(100, Math.max(0, (-bar.value / 60) * 100))}%`,
										background: '#1b1b1d',
									}}
								/>
								{Number.isFinite(bar.held) ? (
									<div
										aria-hidden
										style={{
											position: 'absolute',
											left: 0,
											right: 0,
											top: `${Math.min(100, Math.max(0, (-bar.held / 60) * 100))}%`,
											height: 2,
											background: '#fff',
										}}
										data-flx={`voice.studio2.strip.${track.id}.peak-hold-${bar.side}`}
									/>
								) : null}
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
						))}
					</div>
					<span aria-hidden style={{fontSize: 8, color: '#9c9c9c', lineHeight: 1}}>
						{isStereo ? 'L R' : 'M'}
					</span>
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

			{pluginPopup !== null && track.inserts[pluginPopup] && track.inserts[pluginPopup].plugin !== 'なし' && (
				<PluginPopup track={track} slot={track.inserts[pluginPopup]} index={pluginPopup} onClose={() => setPluginPopup(null)} />
			)}
			{sendWindow !== null && track.sends[sendWindow]?.dest === 'bus' && (
				<SendWindow
					track={track}
					slot={track.sends[sendWindow]}
					index={sendWindow}
					fineStep={fineStep}
					onChange={(patch) => setSend(sendWindow, patch)}
					onRemove={() => {
						set({sends: track.sends.map((sl, i) => (i === sendWindow ? emptySendSlot() : sl))});
						setSendWindow(null);
					}}
					onClose={() => setSendWindow(null)}
				/>
			)}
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

// Plugin editor popup: opened by clicking an assigned insert slot.
// Floating window over the mixer (Esc / ✕ closes), params persist in the
// single studio profile. VST3 slots show the native host status and
// reported latency, and open the plugin's own editor window.
const VstPopupBody: React.FC<{track: TrackState; slot: InsertSlot; index: number}> = ({track, slot, index}) => {
	const [, setTick] = useState(0);
	const [editorError, setEditorError] = useState<string | null>(null);
	useEffect(() => {
		const timer = window.setInterval(() => setTick((t) => t + 1), 250);
		return () => window.clearInterval(timer);
	}, []);
	const status = studioEngine.vstInsertStatus(track.id, index);
	const name = slot.plugin.replace(/^VST3:?/, '') || '未選択';
	return (
		<div style={{color: '#c9c9c9', fontSize: 12, lineHeight: 1.7}}>
			<div>VST3プラグイン「{name}」</div>
			<div style={{color: '#9c9c9c'}}>
				{!status
					? 'ミキサーを有効にするとホストへ接続します。'
					: status.status === 'starting'
						? 'ホストへ接続中…'
						: status.status === 'error'
							? `接続できません: ${status.error ?? '不明なエラー'}（音声は素通りし、処理しているふりはしません）`
							: `接続済み（音声処理中）。レイテンシ: ${status.latencyMs.toFixed(1)}ms（プラグイン申告 ${status.latencySamples}サンプル＋ブリッジ1024サンプル）`}
			</div>
			{status?.status === 'running' && status.hasEditor && status.instanceId !== null ? (
				<button
					type="button"
					style={{marginTop: 8, padding: '6px 14px', borderRadius: 4, border: '1px solid #141415', background: '#3a3a3d', color: '#e2e2e2', fontSize: 12, cursor: 'pointer'}}
					data-flx="voice.studio2.plugin-popup.vst-editor"
					onClick={() => {
						setEditorError(null);
						void getElectronAPI()
							?.vstOpenEditor?.({instanceId: status.instanceId!, title: name})
							.catch((error: unknown) => setEditorError(error instanceof Error ? error.message : String(error)));
					}}
				>
					プラグインエディタを開く
				</button>
			) : null}
			{editorError ? <div style={{color: '#e57373'}}>{editorError}</div> : null}
		</div>
	);
};

const PluginPopup: React.FC<{track: TrackState; slot: InsertSlot; index: number; onClose: () => void}> = ({track, slot, index, onClose}) => {
	const [values, setValues] = useState<Record<string, number>>(() => {
		try {
			const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
			const parsed = raw ? (JSON.parse(raw) as {pluginParams?: Record<string, number>}) : {};
			return parsed.pluginParams ?? {};
		} catch {
			return {};
		}
	});
	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			if (e.key === 'Escape') onClose();
		};
		window.addEventListener('keydown', key);
		return () => window.removeEventListener('keydown', key);
	}, [onClose]);
	const setValue = (key: string, value: number) => {
		setValues((prev) => {
			const next = {...prev, [key]: value};
			try {
				const raw = window.localStorage.getItem(STUDIO_PROFILE_STORAGE_KEY);
				const profile = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
				profile.pluginParams = next;
				window.localStorage.setItem(STUDIO_PROFILE_STORAGE_KEY, JSON.stringify(profile));
				studioEngine.refreshPluginParams();
			} catch {
				// in-memory only
			}
			return next;
		});
	};
	const isVst = slot.plugin.startsWith('VST3');
	return (
		<div role="dialog" aria-label={`${slot.plugin} 編集`} data-flx="voice.studio2.plugin-popup"
			style={{position: 'fixed', top: 'var(--native-titlebar-height, 32px)', left: 0, right: 0, bottom: 0, zIndex: 950, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center'}}
			onClick={onClose}>
			<div style={{width: 'min(92vw, 520px)', background: '#2b2b2d', color: '#d9d9d9', borderRadius: 8, border: '1px solid rgba(255,255,255,0.16)', boxShadow: '0 16px 48px rgba(0,0,0,0.6)', padding: 14, boxSizing: 'border-box'}}
				onClick={(e) => e.stopPropagation()}>
				<div style={{display: 'flex', alignItems: 'center', height: 28}}>
					<strong style={{flex: 1}}>{track.name} インサート{index + 1}: {slot.plugin}{slot.bypassed ? '（バイパス中）' : ''}</strong>
					<button type="button" aria-label="プラグイン編集を閉じる" title="閉じる (Esc)" onClick={onClose}
						style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}}
						data-flx="voice.studio2.plugin-popup.close">✕</button>
				</div>
				{isVst ? (
					<VstPopupBody track={track} slot={slot} index={index} />
				) : (
					(PLUGIN_PARAMS[slot.plugin] ?? []).map((param) => {
						const key = `${track.id}.${index}.${slot.plugin}.${param.id}`;
						const value = values[key] ?? param.def;
						return (
							<label key={param.id} style={{display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, height: 28}}>
								<span style={{width: 180}}>{param.label}</span>
								<input type="range" min={param.min} max={param.max} step={param.max - param.min > 100 ? 1 : 0.01} value={value}
									onChange={(event) => setValue(key, Number(event.target.value))}
									onClick={(event) => { if (event.altKey) setValue(key, param.def); }}
									title="Alt+クリックで初期値" style={{flex: 1}} aria-label={`${slot.plugin} ${param.label}`} />
								<span style={{width: 90, textAlign: 'right', fontVariantNumeric: 'tabular-nums'}}>{value.toFixed(2).slice(0, 6)} {param.unit}</span>
							</label>
						);
					})
				)}
			</div>
		</div>
	);
};

// PT send window: opened by clicking an assigned send name. Level, pan,
// pre/post-fader and mute are per-send controls living here (and mirrored
// on the strip row). Alt+click resets, Shift fine-adjusts, Esc closes.
const SendWindow: React.FC<{
	track: TrackState;
	slot: SendSlotConfig;
	index: number;
	fineStep: boolean;
	onChange: (patch: Partial<SendSlotConfig>) => void;
	onRemove: () => void;
	onClose: () => void;
}> = ({track, slot, index, fineStep, onChange, onRemove, onClose}) => {
	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			if (e.key === 'Escape') onClose();
		};
		window.addEventListener('keydown', key);
		return () => window.removeEventListener('keydown', key);
	}, [onClose]);
	const letter = String.fromCharCode(65 + index);
	const toggleStyle = (active: boolean): React.CSSProperties => ({
		minWidth: 52,
		height: 24,
		padding: '0 8px',
		background: active ? '#f5c518' : '#3a3a3d',
		color: active ? '#161616' : '#d9d9d9',
		border: '1px solid #141415',
		borderRadius: 2,
		fontSize: 11,
		fontWeight: 700,
		cursor: 'pointer',
	});
	return (
		<div role="dialog" aria-label={`${track.name} センド ${letter} Bus`} data-flx="voice.studio2.send-window"
			style={{position: 'fixed', top: 'var(--native-titlebar-height, 32px)', left: 0, right: 0, bottom: 0, zIndex: 950, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center'}}
			onClick={onClose}>
			<div style={{width: 'min(92vw, 340px)', background: '#2b2b2d', color: '#d9d9d9', borderRadius: 8, border: '1px solid rgba(255,255,255,0.16)', boxShadow: '0 16px 48px rgba(0,0,0,0.6)', padding: 14, boxSizing: 'border-box'}}
				onClick={(e) => e.stopPropagation()}>
				<div style={{display: 'flex', alignItems: 'center', height: 28}}>
					<strong style={{flex: 1}}>{track.name} センド {letter} → Bus</strong>
					<button type="button" aria-label="センドウィンドウを閉じる" title="閉じる (Esc)" onClick={onClose}
						style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}}
						data-flx="voice.studio2.send-window.close">✕</button>
				</div>
				<label style={{display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, height: 32}}>
					<span style={{width: 64}}>レベル</span>
					<input type="range" min={-60} max={12} step={fineStep ? 0.1 : 1} value={slot.levelDb}
						aria-label={`${track.name} センド ${letter} レベル`} aria-valuetext={formatDb(slot.levelDb)}
						onChange={(event) => onChange({levelDb: Number(event.target.value)})}
						onClick={(event) => { if (event.altKey) onChange({levelDb: -60}); }}
						title="Alt+クリックでリセット（-∞）、Shiftで微調整" style={{flex: 1}}
						data-flx="voice.studio2.send-window.level" />
					<span style={{width: 72, textAlign: 'right', fontVariantNumeric: 'tabular-nums'}}>{formatDb(slot.levelDb)}</span>
				</label>
				<div style={{display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, height: 36}}>
					<span style={{width: 64}}>パン</span>
					<Knob label={`${track.name} センド ${letter} パン`} value={slot.pan} min={-50} max={50}
						step={fineStep ? 1 : 5} resetValue={0} onChange={(v) => onChange({pan: v})}
						data-flx="voice.studio2.send-window.pan" />
					<span style={{fontVariantNumeric: 'tabular-nums'}}>{slot.pan === 0 ? 'C' : slot.pan < 0 ? `L${-slot.pan}` : `R${slot.pan}`}</span>
				</div>
				<div style={{display: 'flex', gap: 6, alignItems: 'center', height: 36}}>
					<button type="button" aria-label={`${track.name} センド ${letter} pre/post切替`} aria-pressed={slot.preFader}
						title="pre: フェーダー前（insertOut）/ post: フェーダー・パン・ミュート後"
						onClick={() => onChange({preFader: !slot.preFader})} style={toggleStyle(slot.preFader)}
						data-flx="voice.studio2.send-window.pre-post">
						{slot.preFader ? 'pre' : 'post'}
					</button>
					<button type="button" aria-label={`${track.name} センド ${letter} ミュート`} aria-pressed={slot.muted}
						onClick={() => onChange({muted: !slot.muted})}
						style={{...toggleStyle(slot.muted), background: slot.muted ? '#e08a1e' : '#3a3a3d'}}
						data-flx="voice.studio2.send-window.mute">
						M
					</button>
					<span style={{flex: 1}} />
					<button type="button" onClick={onRemove}
						style={{height: 24, padding: '0 8px', background: 'transparent', color: '#d9d9d9', border: '1px solid #141415', borderRadius: 2, fontSize: 11, cursor: 'pointer'}}
						data-flx="voice.studio2.send-window.no-send">
						No Send（解除）
					</button>
				</div>
			</div>
		</div>
	);
};

// Live PTT indicator: right Ctrl (ControlRight) press/release is shown here
// SE is sounded by the keybind path (PushToTalkSound); display only here.
const PttIndicator: React.FC = () => {
	const [pressed, setPressed] = useState(false);
	useEffect(() => {
		const down = (event: KeyboardEvent) => {
			if (event.code === 'ControlRight' && !event.repeat) {
				setPressed(true);
			}
		};
		const up = (event: KeyboardEvent) => {
			if (event.code === 'ControlRight') {
				setPressed(false);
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
	const [peaks, setPeaks] = useState<Record<string, StereoPeak>>({});
	const [peakHolds, setPeakHolds] = useState<Record<string, StereoPeak>>({});
	const tracksRef = useRef(tracks);
	tracksRef.current = tracks;
	useEffect(() => {
		// 通話中publishグラフへも即時反映する(画面のチェーン=実際の信号)。
		studioEngine.applyConfigs(tracksRef.current);
	}, [tracks]);
	useEffect(() => {
		// Meter refresh fixed at 30 FPS; peak hold is Pro Tools Infinite
		// (never decays; click clears one strip, Alt+click clears all).
		const timer = window.setInterval(() => {
			setEngineOn(studioEngine.running);
			if (!studioEngine.running) return;
			const next: Record<string, StereoPeak> = {};
			for (const t of tracksRef.current) next[t.id] = studioEngine.peakDbfsStereo(t.id);
			setPeaks(next);
			setPeakHolds((prev) => {
				const held: Record<string, StereoPeak> = {};
				for (const t of tracksRef.current) {
					const before = prev[t.id] ?? {left: -Infinity, right: -Infinity};
					held[t.id] = {
						left: updatePeakHold(before.left, next[t.id].left),
						right: updatePeakHold(before.right, next[t.id].right),
					};
				}
				return held;
			});
		}, METER_INTERVAL_MS);
		return () => window.clearInterval(timer);
	}, []);
	const [fineStep, setFineStep] = useState(false);
	useEffect(() => {
		saveTracks(tracks);
	}, [tracks]);
	// Single owner: fixed-mono preamp mirrors VoiceSettings inputVolume.
	// External changes (settings slider / menus) flow in here; strip
	// changes flow out through VoiceSettingsCommands in onChange below.
	useEffect(
		() =>
			VoiceSettings.subscribe(() => {
				const inputVolume = VoiceSettings.getInputVolume();
				setTracks((prev) =>
					prev.map((t) =>
						t.kind === 'fixed-mono' && t.inputPreampPercent !== inputVolume
							? {...t, inputPreampPercent: inputVolume}
							: t,
					),
				);
			}),
		[],
	);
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
						if (engineOn) { studioEngine.stop(); setEngineOn(false); setPeaks({}); setPeakHolds({}); }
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
						peak={peaks[track.id]}
						peakHold={peakHolds[track.id]}
						onClearPeakHold={() => setPeakHolds((prev) => ({...prev, [track.id]: {left: -Infinity, right: -Infinity}}))}
						onClearAllPeakHolds={() => setPeakHolds(Object.fromEntries(tracks.map((t) => [t.id, {left: -Infinity, right: -Infinity}]))) }
						key={track.id}
						track={track}
						fineStep={fineStep}
						onChange={(next) => {
							if (next.kind === 'fixed-mono' && next.inputPreampPercent !== VoiceSettings.getInputVolume()) {
								VoiceSettingsCommands.update({inputVolume: next.inputPreampPercent});
							}
							setTracks((prev) => prev.map((t) => (t.id === next.id ? next : t)));
						}}
						data-flx={`voice.studio2.panel.strip.${track.id}`}
					/>
				))}
			</div>
			{/* Plugin editors are popups opened from insert slots (not inline). */}
		</div>
	);
};

export default StudioPanel;


// Mixer bottom sheet (実機NG: ミキサーが下部に出ない). Portalled to
// document.body so layout ancestors (transform/clipping/stacking in the
// user area) cannot keep it from anchoring to the window bottom.
// Same StudioPanel / same single profile as settings; Esc or ✕ returns.
export const StudioMixerOverlay: React.FC<{onClose: () => void}> = ({onClose}) => {
	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			if (e.key === 'Escape') onClose();
		};
		window.addEventListener('keydown', key);
		return () => window.removeEventListener('keydown', key);
	}, [onClose]);
	return createPortal(
		<div role="dialog" aria-label="ミキサー" style={{position: 'fixed', left: 0, right: 0, top: 'var(--native-titlebar-height, 32px)', bottom: 0, zIndex: 2000, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center'}} onClick={onClose} data-flx="voice.studio2.mixer-overlay">
			<div style={{width: 'min(100vw, 980px)', maxHeight: '92vh', marginBottom: 0, overflowY: 'auto', background: '#262628', color: '#d9d9d9', borderRadius: '8px 8px 0 0', padding: 12, boxSizing: 'border-box'}} onClick={(e) => e.stopPropagation()} data-flx="voice.studio2.mixer-overlay.bottom-sheet">
				<div style={{display: 'flex', alignItems: 'center', height: 32}}>
					<strong style={{flex: 1}}>ミキサー</strong>
					<button type="button" aria-label="ミキサーを閉じる" title="閉じる (Esc)" onClick={onClose} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}} data-flx="voice.studio2.mixer-overlay.close">✕</button>
				</div>
				<StudioPanel data-flx="voice.studio2.mixer-overlay.panel" />
			</div>
		</div>,
		document.body,
	);
};
