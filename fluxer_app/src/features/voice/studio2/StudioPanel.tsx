// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from 'react';
import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {createPortal} from 'react-dom';
import {shouldClosePluginPopupOnPointerDown} from './add41Core.mjs';
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import * as VoiceSettingsCommands from '@app/features/voice/commands/VoiceSettingsCommands';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {refreshWindowsPlaybackDeviceListing} from '@app/features/voice/utils/NativeAudioCaptureBridge';
import {
	emptySendSlot,
	emptySends,
	loadStudioProfile,
	METER_INTERVAL_MS,
	normalizeSends,
	resolveMicPreampPercent,
	sanitizeSavedTrack,
	stripMicPreampForSave,
	updatePeakHold,
	updateStudioProfile,
	studioEngine,
	type SendSlotConfig,
} from './engine';
import {asioSourceOf, assessAsioSupport, formatAsioStatus, parseAsioSource} from './callUiCore.mjs';
import {dynTransferDb, eqResponseDb, matchVstRescanEntry, vstFailureGuidance} from './pluginUiCore.mjs';
import {
	clampSheetRatio,
	clearInsertParams,
	createEscapeStack,
	createSharedStore,
	dedupeAudioDevices,
	deviceIdForFixedMonoSource,
	fixedMonoSourceForDeviceId,
	faderDbToFraction,
	faderDragDb,
	faderFractionToDb,
	formatFaderDb,
	formatPan,
	knobDragValue,
	menuPlacement,
	menuScrollCloses,
	meterDbToFraction,
	parseInsertDragData,
	parsePanInput,
	remapInsertParams,
	sheetRatioFromPointer,
	splitLayoutHeights,
	snapFaderDb,
	snapKnobValue,
	STUDIO_Z,
	toggleSheetRatio,
	updateClipLatch,
	type SharedStore,
} from './sheetCore.mjs';

// Studio mixer panel (audio settings). Self-contained UI: state lives in a
// single localStorage profile shared with the Discord settings tab and the
// debug log section. The mixer graph runs inside the base voice input
// AudioContext (AF1): during a call its Master OUT is the published track,
// outside a call the same context lease drives a preview. This panel only
// controls that graph; it never creates a second context or capture.
// PT grammar (PT_Design reference only; dummy ui-mock3 is primary):
// fixed INSERTS->SENDS(A-E)->I/O->pan->fader/meter->name order,
// Master pinned right, Alt reset, Shift fine, dB readout.
// No status/system-info bar above the strips (io build31: 上部システム
// 情報やPTT状況は不要); diagnostics live in the debug log section.


const INSERT_OPTIONS = ['なし', 'iEQ', 'iGATE', 'iCOMP', 'iLIMIT', 'VST3'] as const;
// Display names only; internal IDs are save keys (renaming = param loss).
const BUILTIN_DISPLAY: Record<string,string> = {iEQ:'EQ', iGATE:'Gate', iCOMP:'Compressor', iLIMIT:'Limiter'};
const displayInsert = (v: string): string => BUILTIN_DISPLAY[v] ?? v;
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
		// ─ = 未選択 (io build32): nothing is connected until the user picks
		// an input/output/app source; no unconnected warning is shown.
		inputSource: '─',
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
	'extra-stereo': ['─', 'アプリ音声（ステレオ）'],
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
		// Drop default/communications aliases + exact repeats (io build31:
		// 入力デバイス重複); same-label distinct devices stay.
		deviceCache = dedupeAudioDevices(devices)
			.filter((d) => (d.kind === 'audioinput' || d.kind === 'audiooutput') && d.deviceId !== '')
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
async function loadVst3Catalog(forceRescan = false): Promise<Array<VstCatalogEntry>> {
	if (vstCache && !forceRescan) return vstCache;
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
			// Fixed-mono device: VoiceSettings inputDeviceId is the
			// single owner (io build35); the strip is its view.
			...(t.kind === 'fixed-mono'
				? {inputSource: fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId())}
				: {}),
		}));
	try {
		const parsed = loadStudioProfile() as {tracks?: unknown};
		if (!Array.isArray(parsed.tracks)) return withMicPreamp(defaultTracks());
		const defaults = defaultTracks();
		return defaults.map((fallback) => {
			const saved = (parsed.tracks as Array<Partial<TrackState>>).find(
				(t) => t && typeof t === 'object' && t.id === fallback.id,
			);
			if (!saved) return fallback;
			// Same type/range validation as the engine loader: a
			// semantically corrupt saved value must not bypass it via
			// the panel store and re-apply to the publish graph.
			const savedClean = sanitizeSavedTrack(saved as never, fallback as never) as Partial<TrackState>;
			return {
				...fallback,
				...savedClean,
				id: fallback.id,
				kind: fallback.kind,
				inputPreampPercent: resolveMicPreampPercent(fallback.kind, savedClean.inputPreampPercent, VoiceSettings.getInputVolume()),
				...(fallback.kind === 'fixed-mono'
					? {inputSource: fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId())}
					: {}),
				inserts: emptyInserts().map((slot, i) => { const ins = Array.isArray(saved.inserts) ? saved.inserts[i] : undefined; return ins && typeof ins === 'object' && typeof ins.plugin === 'string' ? {...slot, ...ins, bypassed: typeof ins.bypassed === 'boolean' ? ins.bypassed : slot.bypassed} : slot; }),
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

function saveTracks(tracks: Array<TrackState>): boolean {
	// Shared profile updater: never clobbers Discord token / plugin params,
	// and never erases VST state saved by the engine after this panel's
	// state was loaded (fader move must not delete plugin state).
	return updateStudioProfile((profile) => {
		const existingTracks = Array.isArray(profile.tracks) ? (profile.tracks as Array<TrackState>) : [];
		const merged = tracks.map((track) => {
			const existing = existingTracks.find((t) => t.id === track.id);
			if (!existing) return track;
			return {
				...track,
				inserts: track.inserts.map((slot, i) => {
					const existingSlot = existing.inserts?.[i];
					const samePlugin =
						existingSlot && existingSlot.vstPath === slot.vstPath && existingSlot.vstClassId === slot.vstClassId;
					return samePlugin ? {...slot, vstState: slot.vstState ?? existingSlot?.vstState} : slot;
				}),
			};
		});
		profile.tracks = stripMicPreampForSave(merged);
	});
}

// Escape layers: sheet < menu < plugin/send/picker. One Escape closes
// only the topmost layer (previously every layer's own keydown listener
// fired, so one Esc closed the picker AND the sheet under it).
const escapeStack = createEscapeStack();
let escapeListenerInstalled = false;
function useEscapeLayer(active: boolean, close: () => void): void {
	const closeRef = useRef(close);
	closeRef.current = close;
	useEffect(() => {
		if (!active) return;
		if (!escapeListenerInstalled) {
			escapeListenerInstalled = true;
			window.addEventListener('keydown', (event) => {
				const target = event.target as HTMLElement | null;
				if (event.key === 'Escape' && target?.dataset?.escapeLocal === 'true') return;
				if (event.key === 'Escape' && escapeStack.handleEscape()) {
					event.preventDefault();
					event.stopPropagation();
				}
			}, true);
		}
		return escapeStack.push('layer', () => closeRef.current());
	}, [active]);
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
	// Native dropdown list follows colorScheme; without it the list is
	// white-on-white in dark mode (io build31).
	colorScheme: 'dark',
	background: '#111214',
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
	// Full-scale drag distance: pan 140px, preamp 200px (reference).
	fullScalePx?: number;
	snapPoints?: Array<number>;
	snapThreshold?: number;
	'data-flx'?: string;
}
const Knob: React.FC<KnobProps> = ({label, value, min, max, step, resetValue, onChange, fullScalePx = 140, snapPoints, snapThreshold = 0, ...rest}) => {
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
				event.preventDefault();
				// Incremental drag from the last pointer Y: toggling Shift
				// mid-drag changes only the rate (0.1x), never jumps.
				let lastY = event.clientY;
				let current = value;
				const move = (e: PointerEvent) => {
					const deltaPx = e.clientY - lastY;
					lastY = e.clientY;
					current = knobDragValue({startValue: current, deltaPx, fullScalePx, min, max, fine: e.shiftKey});
					if (snapPoints) current = snapKnobValue(current, snapPoints, snapThreshold);
					onChange(Math.round(current * 100) / 100);
				};
				const up = () => {
					window.removeEventListener('pointermove', move);
					window.removeEventListener('pointerup', up);
					window.removeEventListener('pointercancel', up);
				};
				window.addEventListener('pointermove', move);
				window.addEventListener('pointerup', up);
				window.addEventListener('pointercancel', up);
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

// Editable pan readout (L100/C/R100): type L37 / C / R100 / -40, Enter
// or blur commits, Esc reverts. Display and input share formatPan.
const PanValueInput: React.FC<{label: string; value: number; onChange: (v: number) => void; dataFlx: string}> = ({label, value, onChange, dataFlx}) => {
	const [editing, setEditing] = useState<string | null>(null);
	return (
		<input
			aria-label={`${label} 数値入力（L100/C/R100）`}
			data-escape-local="true"
			value={editing ?? formatPan(value)}
			onFocus={(event) => { setEditing(formatPan(value)); event.target.select(); }}
			onChange={(event) => setEditing(event.target.value)}
			onBlur={() => {
				if (editing !== null) {
					const parsed = parsePanInput(editing);
					if (parsed !== null) onChange(parsed);
				}
				setEditing(null);
			}}
			onKeyDown={(event) => {
				if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
				if (event.key === 'Escape') { setEditing(null); (event.target as HTMLInputElement).blur(); }
				event.stopPropagation();
			}}
			style={{width: 34, height: 20, boxSizing: 'border-box', background: '#1b1b1d', color: '#d9d9d9', border: 'none', borderRadius: 2, fontSize: 10, fontWeight: 700, textAlign: 'center', fontVariantNumeric: 'tabular-nums', padding: 0}}
			data-flx={dataFlx}
		/>
	);
};

// Custom fader (reference): taper piecewise-linear, grab-offset kept,
// 0dB snap +-0.25, cap 26x18, double-click / Alt-click = 0dB, Shift
// fine (incremental, toggling mid-drag never jumps), pointercancel safe.
const Fader: React.FC<{label: string; valueDb: number; onChange: (db: number) => void; dataFlx: string; 'aria-valuetext'?: string}> = ({label, valueDb, onChange, dataFlx, ...rest}) => {
	const height = 164;
	const capHeight = 18;
	const fraction = faderDbToFraction(valueDb);
	return (
		<div
			role="slider"
			aria-label={label}
			aria-valuemin={-60}
			aria-valuemax={12}
			aria-valuenow={Math.round(valueDb * 10) / 10}
			aria-valuetext={rest['aria-valuetext'] ?? `${formatFaderDb(valueDb)} dB`}
			tabIndex={0}
			title="ドラッグで調整。Alt+クリックでリセット、Shift で微調整、ダブルクリックでも0dB"
			onKeyDown={(event) => {
				const stepDb = event.shiftKey ? 0.1 : 1;
				if (event.key === 'ArrowUp' || event.key === 'ArrowRight') { event.preventDefault(); onChange(Math.min(12, valueDb + stepDb)); }
				if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') { event.preventDefault(); onChange(Math.max(-60, valueDb - stepDb)); }
				if (event.key === 'Home') onChange(12);
				if (event.key === 'End') onChange(-60);
			}}
			onDoubleClick={() => onChange(0)}
			onPointerDown={(event) => {
				if (event.altKey) {
					onChange(0);
					return;
				}
				event.preventDefault();
				const rect = event.currentTarget.getBoundingClientRect();
				const capCenterY = rect.bottom - fraction * (height - capHeight) - capHeight / 2;
				let current = valueDb;
				// Grabbing the cap keeps the grab offset (no jump); clicking
				// the track jumps to that taper position first.
				if (Math.abs(event.clientY - capCenterY) > capHeight / 2) {
					const clicked = 1 - (event.clientY - rect.top) / height;
					current = faderDragDb({startDb: faderFractionToDb(clicked), deltaPx: 0, heightPx: height, fine: false});
					onChange(snapFaderDb(Math.round(current * 100) / 100));
				}
				let lastY = event.clientY;
				const move = (e: PointerEvent) => {
					const deltaPx = e.clientY - lastY;
					lastY = e.clientY;
					current = faderDragDb({startDb: current, deltaPx, heightPx: height - capHeight, fine: e.shiftKey});
					// Emit snapped, keep `current` raw: snapping the
					// accumulator traps Shift-fine drags at 0 dB.
					onChange(snapFaderDb(Math.round(current * 100) / 100));
				};
				const up = () => {
					window.removeEventListener('pointermove', move);
					window.removeEventListener('pointerup', up);
					window.removeEventListener('pointercancel', up);
				};
				window.addEventListener('pointermove', move);
				window.addEventListener('pointerup', up);
				window.addEventListener('pointercancel', up);
			}}
			style={{width: 32, height, position: 'relative', flex: 'none', cursor: 'ns-resize', touchAction: 'none'}}
			data-flx={dataFlx}
		>
			<div aria-hidden style={{position: 'absolute', left: '50%', top: 0, height: '100%', width: 3, marginLeft: -1, background: '#141415', boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.07)'}} />
			<div
				aria-hidden
				style={{
					position: 'absolute',
					left: '50%',
					marginLeft: -13,
					width: 26, height: 18,
					bottom: fraction * (height - capHeight),
					borderRadius: 2,
					background: '#4b4b4e',
					border: '1px solid #101011',
					boxShadow: 'inset 0 8px 0 -7px #f2f2f2, inset 0 -8px 0 -7px rgba(0,0,0,0.6)',
					boxSizing: 'border-box',
				}}
				className="studio2-fader-cap"
				data-flx={`${dataFlx}-cap`}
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
	clipLatched?: boolean;
	onClearClip?: () => void;
	// Safety valve (spec: 0dBFS 3s sustained -> track mute, manual release
	// only). State is the engine's latched state (subscribeSafetyValve /
	// safetyValveState); release calls manualResetSafetyValve.
	safetyTripped?: boolean;
	onReleaseSafety?: () => void;
	onClearPeakHold?: () => void;
	onClearAllPeakHolds?: () => void;
	track: TrackState;
	fineStep: boolean;
	onChange: (next: TrackState) => void;
	onRequestAppAudio?: () => void;
}

interface MenuAnchor {left: number; top: number; bottom: number; right: number}
const rectOf = (el: HTMLElement): MenuAnchor => {
	const r = el.getBoundingClientRect();
	return {left: r.left, top: r.top, bottom: r.bottom, right: r.right};
};

const TrackStrip: React.FC<TrackStripProps> = ({
	track,
	fineStep,
	onChange,
	onRequestAppAudio,
	peak = {left: -Infinity, right: -Infinity},
	peakHold = {left: -Infinity, right: -Infinity},
	clipLatched = false,
	onClearClip,
	safetyTripped = false,
	onReleaseSafety,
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
	const [insertMenu, setInsertMenu] = useState<{index: number; anchor: MenuAnchor} | null>(null);
	const [pluginPopup, setPluginPopup] = useState<number | null>(null);
	const [vstCatalog, setVstCatalog] = useState<Array<VstCatalogEntry>>([]);
	const audioDevices = useAudioDevices();
	// Extra-track output loopback choices are native playback endpoints
	// (WASAPI ids), not enumerateDevices hashes: only endpoint ids can
	// narrow the armed system capture to the selected output.
	const [playbackDevices, setPlaybackDevices] = useState<
		Awaited<ReturnType<typeof refreshWindowsPlaybackDeviceListing>>
	>([]);
	useEffect(() => {
		if (track.kind !== 'extra-stereo') return;
		let cancelled = false;
		void refreshWindowsPlaybackDeviceListing().then((listed) => {
			if (!cancelled) setPlaybackDevices(listed);
		});
		return () => {
			cancelled = true;
		};
	}, [track.kind]);
	// ASIO drivers for the extra-stereo IN selector: real native
	// enumeration only. assessAsioSupport gates the list, so no
	// drivers / non-Windows / missing native bridge shows no ASIO
	// group at all instead of a fake choice.
	const [asioDrivers, setAsioDrivers] = useState<Array<{id: string; name: string}>>([]);
	useEffect(() => {
		if (track.kind !== 'extra-stereo') return;
		let cancelled = false;
		const refresh = () => {
			const api = getElectronAPI();
			if (!api?.listAsioDrivers) {
				if (!cancelled) setAsioDrivers([]);
				return;
			}
			void api
				.listAsioDrivers()
				.then((listed) => {
					if (cancelled) return;
					const support = assessAsioSupport(listed);
					setAsioDrivers(support.state === 'available' ? support.drivers : []);
				})
				.catch(() => {
					if (!cancelled) setAsioDrivers([]);
				});
		};
		refresh();
		navigator.mediaDevices?.addEventListener?.('devicechange', refresh);
		return () => {
			cancelled = true;
			navigator.mediaDevices?.removeEventListener?.('devicechange', refresh);
		};
	}, [track.kind]);
	// ASIO status line (add45): measured state (接続中/フレーム未着/
	// 停止/無音/音あり/エラー) polled from the engine while an ASIO
	// source is selected, so selecting ASIO always shows what is
	// happening instead of a silent selector.
	const asioSelected = track.kind === 'extra-stereo' && parseAsioSource(track.inputSource) !== null;
	const [, setAsioTick] = useState(0);
	useEffect(() => {
		if (!asioSelected) return;
		const timer = window.setInterval(() => setAsioTick((t) => t + 1), 250);
		return () => window.clearInterval(timer);
	}, [asioSelected]);
	const asioStatus = asioSelected ? studioEngine.asioStatus() : null;
	const [sendMenu, setSendMenu] = useState<{index: number; anchor: MenuAnchor} | null>(null);
	const [sendWindow, setSendWindow] = useState<number | null>(null);
	const [insertSearch, setInsertSearch] = useState('');
	const [insertDrag, setInsertDrag] = useState<{from: number; over: number | null; copy: boolean} | null>(null);
	const suppressInsertClick = useRef(false);
	useEscapeLayer(Boolean(insertMenu || sendMenu), () => { setInsertMenu(null); setSendMenu(null); });
	useEffect(() => {
		if (!insertMenu && !sendMenu) return;
		const close = () => { setInsertMenu(null); setSendMenu(null); };
		// Scrolling inside the open menu (picker list) must not close it;
		// only an outside scroll (strip bank moving under the anchor) does.
		const onScroll = (event: Event) => {
			const menuRoot = document.querySelector('[data-studio-menu="open"]');
			if (menuScrollCloses(event.target as Node, menuRoot)) close();
		};
		window.addEventListener('resize', close);
		window.addEventListener('scroll', onScroll, true);
		return () => {
			window.removeEventListener('resize', close);
			window.removeEventListener('scroll', onScroll, true);
		};
	}, [insertMenu, sendMenu]);
	// Insert slot move/copy with plugin params following the slot, and
	// plugin change/removal clearing that slot's params (no leftovers).
	const applyInsertOrder = (order: Array<number>, inserts: Array<InsertSlot>) => {
		updateStudioProfile((profile) => {
			const params = (profile.pluginParams as Record<string, number> | undefined) ?? {};
			profile.pluginParams = remapInsertParams(params, track.id, order);
		});
		studioEngine.refreshPluginParams();
		set({inserts});
	};
	const moveInsert = (from: number, to: number, copy: boolean) => {
		if (from === to) return;
		const order = track.inserts.map((_, i) => i);
		const inserts = [...track.inserts];
		if (copy) {
			order[to] = from;
			inserts[to] = {...inserts[from]};
		} else {
			const [movedOrder] = order.splice(from, 1);
			order.splice(to, 0, movedOrder);
			const [moved] = inserts.splice(from, 1);
			inserts.splice(to, 0, moved);
		}
		applyInsertOrder(order, inserts);
	};
	const setInsertPlugin = (index: number, patch: Partial<InsertSlot>) => {
		const current = track.inserts[index];
		const samePlugin = current.plugin === patch.plugin && current.vstPath === patch.vstPath && current.vstClassId === patch.vstClassId;
		if (!samePlugin) updateStudioProfile((profile) => {
			const params = (profile.pluginParams as Record<string, number> | undefined) ?? {};
			profile.pluginParams = clearInsertParams(params, track.id, index);
		});
		if (!samePlugin) studioEngine.refreshPluginParams();
		set({inserts: track.inserts.map((sl, i) => (i === index ? {...sl, ...patch} : sl))});
	};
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
					<span style={{fontSize: 9, color: '#9c9c9c', fontVariantNumeric: 'tabular-nums', width: 82, textAlign: 'right', flex: 'none', whiteSpace: 'nowrap'}} data-flx="voice.studio2.strip.master-latency">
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
					<button
						type="button"
						aria-label={`${track.name} クリップ表示クリア`}
						title="クリップ（0dBFSでラッチ、クリックでクリア）"
						onClick={() => onClearClip?.()}
						style={{
							width: 8,
							height: 8,
							padding: 0,
							border: 'none',
							borderRadius: 2,
							background: clipLatched ? '#e5392e' : '#1b1b1d',
							cursor: 'pointer',
						}}
						data-flx={`voice.studio2.strip.${track.id}.clip-latch`}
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
						fullScalePx={200}
						snapPoints={[100]}
						snapThreshold={3}
						onChange={(v) => set({inputPreampPercent: Math.round(v)})}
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
				{track.inserts.map((slot, index) => {
					const vstStatus = slot.plugin.startsWith('VST3') ? studioEngine.vstInsertStatus(track.id, index) : null;
					const search = insertSearch.trim().toLowerCase();
					const visibleBuiltins = INSERT_OPTIONS.filter((option) => !search || option.toLowerCase().includes(search) || (option === 'なし' && 'no insert'.includes(search)));
					const visibleVst = vstCatalog.filter((vst) => !search || vst.name.toLowerCase().includes(search) || (vst.shellName ?? '').toLowerCase().includes(search));
					const openInsertMenu = (anchorEl: HTMLElement) => {
						setInsertSearch('');
						setInsertMenu({index, anchor: rectOf(anchorEl)});
						void loadVst3Catalog().then(setVstCatalog);
					};
					return (
					<div
						key={index}
						data-insert-row={index}
						onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = event.altKey ? 'copy' : 'move'; }}
						onDrop={(event) => {
							event.preventDefault();
							const data = parseInsertDragData(event.dataTransfer.getData('text/plain'), track.inserts.length);
							if (!data) return;
							moveInsert(data.from, index, data.copy || event.altKey);
						}}
						onPointerDown={(event) => {
							// Whole-slot drag with a click threshold: a plain
							// click still opens the editor/menu, movement past
							// 4px becomes a reorder/copy drag (Alt = copy).
							if (event.button !== 0 || slot.plugin === 'なし') return;
							const startX = event.clientX;
							const startY = event.clientY;
							let dragging = false;
							const move = (e: PointerEvent) => {
								if (!dragging && Math.hypot(e.clientX - startX, e.clientY - startY) < 4) return;
								dragging = true;
								const row = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('[data-insert-row]');
								const over = row ? Number(row.getAttribute('data-insert-row')) : null;
								setInsertDrag({from: index, over: Number.isInteger(over) ? over : null, copy: e.altKey});
							};
							const up = (e: PointerEvent) => {
								window.removeEventListener('pointermove', move);
								window.removeEventListener('pointerup', up);
								window.removeEventListener('pointercancel', up);
								if (dragging) {
									suppressInsertClick.current = true;
									const row = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('[data-insert-row]');
									const over = row ? Number(row.getAttribute('data-insert-row')) : null;
									if (Number.isInteger(over) && over !== null) moveInsert(index, over, e.altKey);
								}
								setInsertDrag(null);
							};
							window.addEventListener('pointermove', move);
							window.addEventListener('pointerup', up);
							window.addEventListener('pointercancel', up);
						}}
						onContextMenu={(event) => {
							event.preventDefault();
							openInsertMenu(event.currentTarget);
						}}
						style={{
							display: 'flex', gap: 2, marginTop: 1, alignItems: 'center', position: 'relative',
							opacity: insertDrag?.from === index ? 0.55 : 1,
							outline: insertDrag && insertDrag.over === index && insertDrag.from !== index ? '2px dashed #f5c518' : 'none',
							outlineOffset: -1,
							cursor: insertDrag ? (insertDrag.copy ? 'copy' : 'move') : undefined,
						}}
						data-flx={`voice.studio2.strip.${track.id}.insert-row-${index}`}
					>
						<span
							draggable
							title="ドラッグで並び替え（Alt+ドラッグでコピー）"
							onDragStart={(event) => {
								event.dataTransfer.setData('text/plain', JSON.stringify({from: index, copy: event.altKey}));
								event.dataTransfer.effectAllowed = event.altKey ? 'copy' : 'move';
							}}
							style={{width: 10, color: '#8f8f8f', fontSize: 10, flex: 'none', cursor: 'grab', textAlign: 'center'}}
							data-flx={`voice.studio2.strip.${track.id}.insert-grip-${index}`}
						>
							{String.fromCharCode(65 + index)}
						</span>
						<button
							type="button"
							className={slot.inactive ? 'studio2-slot slotInactive' : slot.plugin === 'なし' ? 'studio2-slot studio2-slot-empty' : 'studio2-slot'}
							aria-label={`${track.name} インサート ${index + 1}${slot.bypassed ? ' バイパス中' : ''}${slot.inactive ? ' 無効' : ''}（Ctrl+クリックでバイパス、Ctrl+Alt+クリックで無効化、右クリックでメニュー）`}
							aria-haspopup="menu"
							aria-expanded={insertMenu?.index === index}
							onClick={(event) => {
								if (suppressInsertClick.current) { suppressInsertClick.current = false; return; }
								if ((event.ctrlKey || event.metaKey) && event.altKey) {
									if (slot.plugin !== 'なし') set({inserts: track.inserts.map((sl, i) => (i === index ? {...sl, inactive: !sl.inactive} : sl))});
								} else if (event.ctrlKey || event.metaKey) {
									if (slot.plugin !== 'なし') set({inserts: track.inserts.map((sl, i) => (i === index ? {...sl, bypassed: !sl.bypassed} : sl))});
								} else if (slot.plugin !== 'なし' && !event.altKey) setPluginPopup(index);
								else if (insertMenu?.index === index) setInsertMenu(null);
								else openInsertMenu(event.currentTarget);
							}}
							style={{
								...selectStyle,
								flex: 1,
								minWidth: 0,
								height: 18,
								fontSize: 10,
								padding: '0 4px',
								textAlign: 'left',
								cursor: 'pointer',
								display: 'flex',
								alignItems: 'center',
								gap: 3,
								background: slot.inactive ? '#2a2a2c' : slot.bypassed ? '#323234' : slot.plugin === 'なし' ? '#1b1b1d' : '#3a3a3d',
								color: slot.inactive ? '#767676' : slot.bypassed ? '#8a8a8a' : slot.plugin === 'なし' ? '#6f6f6f' : '#e2e2e2',
								fontStyle: slot.inactive ? 'italic' : 'normal',
							}}
							data-flx={`voice.studio2.strip.${track.id}.insert-${index}`}
						>
							<span style={{flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'}}>{slot.plugin === 'なし' ? '—' : displayInsert(slot.plugin)}</span>
							{vstStatus?.status === 'error' ? (
								<span title={vstStatus.error ?? 'VST3接続エラー'} style={{flex: 'none', background: '#e5392e', color: '#fff', borderRadius: 2, padding: '0 3px', fontWeight: 800}} data-flx={`voice.studio2.strip.${track.id}.insert-${index}-vst-error`}>!</span>
							) : vstStatus?.status === 'starting' ? (
								<span title="VST3起動中" style={{flex: 'none', color: '#f5c518', fontWeight: 700}} data-flx={`voice.studio2.strip.${track.id}.insert-${index}-vst-starting`}>…</span>
							) : null}
							{slot.inactive ? <span style={{flex: 'none', fontWeight: 700}}>OFF</span> : slot.bypassed ? <span style={{flex: 'none', fontWeight: 700}}>BYP</span> : null}
						</button>
						<button
							type="button"
							aria-label={`${track.name} インサート ${index + 1} メニュー`}
							aria-haspopup="menu"
							aria-expanded={insertMenu?.index === index}
							onClick={(event) => {
								if (insertMenu?.index === index) setInsertMenu(null);
								else openInsertMenu(event.currentTarget);
							}}
							style={{width: 14, height: 18, padding: 0, background: '#3a3a3d', color: '#bdbdbd', border: '1px solid #141415', borderRadius: 2, fontSize: 9, cursor: 'pointer', flex: 'none'}}
							data-flx={`voice.studio2.strip.${track.id}.insert-${index}-selector`}
						>
							▾
						</button>
						{insertMenu?.index === index && createPortal(
							<>
							<div style={{position: 'fixed', left: 0, right: 0, top: 'var(--native-titlebar-height, 32px)', bottom: 0, zIndex: STUDIO_Z.menu}} onClick={() => setInsertMenu(null)} data-flx="voice.studio2.menu-backdrop" />
							<div role="menu" data-studio-menu="open" aria-label={`${track.name} インサート ${index + 1} メニュー`} style={{position: 'fixed', ...menuPlacement(insertMenu.anchor, {width: 288, height: 380}, {width: window.innerWidth, height: window.innerHeight}), zIndex: STUDIO_Z.menu + 1, width: 288, maxHeight: 380, overflowY: 'auto', overscrollBehavior: 'contain', scrollbarGutter: 'stable', padding: 10, boxSizing: 'border-box', borderRadius: 4, background: '#2b2b2d', border: '1px solid #141415', boxShadow: '0 8px 24px rgba(0,0,0,0.5)'}} data-flx={`voice.studio2.strip.${track.id}.insert-menu-${index}`}>
								<input
									type="search"
									aria-label="プラグイン検索"
									placeholder="プラグイン検索"
									value={insertSearch}
									autoFocus
									onChange={(event) => setInsertSearch(event.target.value)}
									onKeyDown={(event) => event.stopPropagation()}
									style={{width: '100%', height: 26, boxSizing: 'border-box', marginBottom: 6, background: '#1b1b1d', color: '#e2e2e2', border: '1px solid #141415', borderRadius: 2, fontSize: 11, padding: '0 6px'}}
									data-flx={`voice.studio2.strip.${track.id}.insert-menu-${index}-search`}
								/>
								{visibleBuiltins.map((option) => (
									<button key={option} type="button" role="menuitem" aria-pressed={slot.plugin === option}
										onClick={() => { setInsertPlugin(index, {plugin: option, vstPath: undefined, vstClassId: undefined, vstState: undefined, bypassed: false, inactive: false}); setInsertMenu(null); }}
										style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: slot.plugin === option ? '#3a3a3d' : 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>
										{option === 'なし' ? 'No Insert（解除）' : displayInsert(option)}
									</button>
								))}
								<div style={{borderTop: '1px solid #333', padding: '4px 8px', color: '#9c9c9c', fontSize: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
									<span>VST3（インストール済み）</span>
									<button type="button" data-flx="voice.studio2.vst-rescan" onClick={() => void loadVst3Catalog(true).then(setVstCatalog)} style={{border: 'none', background: 'transparent', color: '#9c9c9c', fontSize: 10, cursor: 'pointer', padding: 0}}>再スキャン</button>
								</div>
								{visibleVst.length === 0 ? (
									<div style={{padding: '4px 8px', color: '#767676', fontSize: 11}}>{vstCatalog.length === 0 ? 'VST3が見つかりません（標準フォルダを走査）' : '検索に一致するVST3がありません'}</div>
								) : (
									visibleVst.map((vst) => (
										<button key={`${vst.path}:${vst.classId}`} type="button" role="menuitem" disabled={!vst.classId} title={vst.error ?? `${vst.shellName ? `${vst.shellName} / ` : ''}${vst.path}`} aria-pressed={slot.vstClassId === vst.classId && slot.vstPath === vst.path}
											onClick={() => { setInsertPlugin(index, {plugin: `VST3:${vst.name}`, vstPath: vst.path, vstClassId: vst.classId, vstState: undefined, bypassed: false, inactive: false}); setInsertMenu(null); setPluginPopup(index); }}
											style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: slot.vstClassId === vst.classId && slot.vstPath === vst.path ? '#3a3a3d' : 'transparent', color: vst.classId ? '#e2e2e2' : '#c9a86a', fontSize: 11, cursor: vst.classId ? 'pointer' : 'not-allowed', opacity: vst.classId ? 1 : 0.75}}>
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
								{slot.plugin !== 'なし' && (
									<>
									<button type="button" role="menuitem" aria-pressed={slot.bypassed}
										onClick={() => { set({inserts: track.inserts.map((sl, i) => i === index ? {...sl, bypassed: !sl.bypassed} : sl)}); setInsertMenu(null); }}
										style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderTop: '1px solid #333', borderRadius: 2, background: 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>
										バイパス{slot.bypassed ? '解除' : ''}（Ctrl+クリック）
									</button>
									<button type="button" role="menuitem" aria-pressed={slot.inactive === true}
										onClick={() => { set({inserts: track.inserts.map((sl, i) => i === index ? {...sl, inactive: !sl.inactive} : sl)}); setInsertMenu(null); }}
										style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>
										無効化{slot.inactive ? '解除' : ''}（Ctrl+Alt+クリック）
									</button>
									</>
								)}
							</div>
							</>,
							document.body,
						)}
					</div>
					);
				})}

			</div>

			{/* Sends A-E, PT grammar: empty slot click opens the assignment
			    menu; assigned name click opens the send window (level / pan /
			    pre-post / mute); Ctrl/Cmd-click toggles send mute; right-click
			    or Alt-click reopens the assignment menu (No Send first).
			    New sends start silent (-60 dB) with the fader shown inline.
			    Bus/Master strips cannot take sends (self-feedback guard). */}
			<div
				style={{...sectionStyle, height: 212, display: 'flex', flexDirection: 'column'}}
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
									aria-expanded={assigned ? sendWindow === index : sendMenu?.index === index}
									aria-label={assigned ? `${track.name} センド ${letter} Bus ${formatDb(slot.levelDb)} ${slot.preFader ? 'pre' : 'post'}${slot.muted ? ' ミュート中' : ''}（クリックでセンドウィンドウ、Ctrl+クリックでミュート切替、右クリックで割当メニュー）` : `${track.name} センド ${letter} 空き（クリックで割当メニュー）`}
									title={assigned ? 'クリック: センドウィンドウ / Ctrl+クリック: ミュート切替 / 右クリック・Alt+クリック: 割当メニュー' : 'クリック: 割当メニュー'}
									onClick={(event) => {
										if (assigned && (event.ctrlKey || event.metaKey)) {
											setSend(index, {muted: !slot.muted});
										} else if (assigned && event.altKey) {
											setSendMenu(sendMenu?.index === index ? null : {index, anchor: rectOf(event.currentTarget)});
										} else if (assigned) {
											setSendWindow(index);
										} else {
											setSendMenu(sendMenu?.index === index ? null : {index, anchor: rectOf(event.currentTarget)});
										}
									}}
									onContextMenu={(event) => {
										event.preventDefault();
										setSendMenu({index, anchor: rectOf(event.currentTarget)});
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
											<span style={{fontVariantNumeric: 'tabular-nums', flex: 'none', width: 52, textAlign: 'right', whiteSpace: 'nowrap'}}>{formatDb(slot.levelDb)}</span>
											<span style={{flex: 'none', color: slot.preFader ? '#f5c518' : '#8f8f8f'}}>{slot.preFader ? 'pre' : 'post'}</span>
											{slot.muted ? (
												<span aria-hidden style={{flex: 'none', background: '#e08a1e', color: '#161616', borderRadius: 2, padding: '0 3px', fontWeight: 700}}>M</span>
											) : null}
										</>
									) : (
										<span>—</span>
									)}
								</button>
								{sendMenu?.index === index && createPortal(
								<>
								<div style={{position: 'fixed', left: 0, right: 0, top: 'var(--native-titlebar-height, 32px)', bottom: 0, zIndex: STUDIO_Z.menu}} onClick={() => setSendMenu(null)} data-flx="voice.studio2.menu-backdrop" />
									<div role="menu" data-studio-menu="open" aria-label={`${track.name} センド ${letter} 割当メニュー`} style={{position: 'fixed', ...menuPlacement(sendMenu.anchor, {width: 170, height: 96}, {width: window.innerWidth, height: window.innerHeight}), zIndex: STUDIO_Z.menu + 1, width: 170, padding: 4, borderRadius: 4, background: '#1e1e20', border: '1px solid #141415', boxShadow: '0 8px 24px rgba(0,0,0,0.5)'}} data-flx={`voice.studio2.strip.${track.id}.send-menu-${letter.toLowerCase()}`}>
										{assigned && (
											<button type="button" role="menuitem" onClick={() => { set({sends: track.sends.map((sl, i) => (i === index ? emptySendSlot() : sl))}); setSendMenu(null); }} style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>No Send（解除）</button>
										)}
									<button type="button" role="menuitem" aria-pressed={assigned} onClick={() => { if (!assigned) setSend(index, {dest: 'bus', levelDb: -60, pan: 0, preFader: false, muted: false}); setSendMenu(null); }} style={{display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', border: 'none', borderRadius: 2, background: assigned ? '#3a3a3d' : 'transparent', color: '#e2e2e2', fontSize: 11, cursor: 'pointer'}}>{assigned ? '✓ ' : ''}Bus</button>
								</div>
								</>,
								document.body,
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
				{/* アプリ選択はセンド最下部 (io build35: インサート最下部から移動)。
				    marginTop auto pins it to the section bottom so assigned
				    send faders never move it (ガタつき防止). */}
				{track.kind === 'extra-stereo' && (
					<button type="button" aria-label={`${track.name} アプリ音声を選択`} title="アプリ音声を選択" onClick={() => { onRequestAppAudio?.(); }} style={{display:'block',width:'100%',height:20,marginTop:'auto',padding:'0 4px',border:'none',borderRadius:2,background:'#3a3a3d',color:'#e2e2e2',fontSize:10,cursor:'pointer',whiteSpace:'nowrap',flex:'none'}} data-flx={`voice.studio2.strip.${track.id}.input.app-picker`}>アプリ選択</button>
				)}
			</div>

			{/* I/O (IN/OUT tags). The app-audio picker button sits full-width
			    above the IN selector (io build32) instead of beside it, so it
			    never compresses the selector in the 120px strip; other strips
			    reserve the same row height to keep sections aligned. */}
			<div style={{...sectionStyle, height: 72}} data-flx={`voice.studio2.strip.${track.id}.io`}>
				{asioStatus ? (
					<div
						style={{height: 20, marginBottom: 2, display: 'flex', gap: 2, alignItems: 'center'}}
						data-flx={`voice.studio2.strip.${track.id}.asio-status`}
					>
						<span
							aria-hidden
							style={{
								flex: 'none',
								width: 7,
								height: 7,
								borderRadius: '50%',
								background:
									asioStatus.signal.state === 'signal'
										? '#3fae5a'
										: asioStatus.signal.state === 'error' ||
												asioStatus.signal.state === 'stalled' ||
												asioStatus.signal.state === 'no-frames'
											? '#d9534f'
											: asioStatus.signal.unstable
												? '#e08a1e'
												: '#9c9c9c',
							}}
						/>
						<span
							role="status"
							title={formatAsioStatus(asioStatus)}
							style={{
								flex: 1,
								minWidth: 0,
								fontSize: 9,
								lineHeight: '20px',
								color: '#c9c9c9',
								whiteSpace: 'nowrap',
								overflow: 'hidden',
								textOverflow: 'ellipsis',
								fontVariantNumeric: 'tabular-nums',
							}}
						>
							{`ASIO ${asioStatus.signal.label}`}
							{asioStatus.signal.state === 'signal' || asioStatus.signal.state === 'signal-unstable'
								? ` ${asioStatus.recentPeakDbfs.toFixed(0)}dB`
								: asioStatus.inputChannelNames.length > 0
									? ` ${asioStatus.inputChannelNames.join('/')}`
									: ''}
						</span>
						<button
							type="button"
							aria-label={`${track.name} ASIO再接続`}
							title="ASIOを再接続（停止・無音の切り分け）"
							onClick={() => {
								void studioEngine.reconnectAsioInput().catch((e: unknown) => {
									studioEngine.lastError = `ASIO再接続失敗: ${e instanceof Error ? e.message : String(e)}`;
								});
							}}
							style={{
								flex: 'none',
								height: 16,
								padding: '0 4px',
								border: 'none',
								borderRadius: 2,
								background: '#3a3a3d',
								color: '#e2e2e2',
								fontSize: 9,
								cursor: 'pointer',
							}}
							data-flx={`voice.studio2.strip.${track.id}.asio-reconnect`}
						>
							再接続
						</button>
					</div>
				) : (
					<div aria-hidden style={{height: 20, marginBottom: 2}} />
				)}
				<div style={{display: 'flex', gap: 2, alignItems: 'center', height: 20}}>
					<span style={{...labelStyle, width: 26, flex: 'none'}}>IN</span>
					<select
						aria-label={`${track.name} 入力`}
						style={{...selectStyle, flex: 1, minWidth: 0}}
						value={track.kind === 'fixed-mono' ? fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId()) : track.inputSource}
						onChange={(event) => {
							if (track.kind === 'fixed-mono') {
								// Single owner (io build35): write the same
								// VoiceSettings inputDeviceId the Fluxer audio
								// settings use. Preview capture follows via the
								// engine subscription; during a call the voice
								// processor switches its capture on this setting.
								const deviceId = deviceIdForFixedMonoSource(event.target.value);
								if (deviceId !== null) {
									const unchanged = deviceId === VoiceSettings.getInputDeviceId();
									VoiceSettingsCommands.update({inputDeviceId: deviceId});
									set({inputSource: event.target.value});
									// Reselecting the same device retries a
									// failed capture (no settings change fires).
									if (unchanged) {
										void studioEngine.connectInputDevice(track.kind, event.target.value).catch((e: unknown) => {
											studioEngine.lastError = `入力デバイス接続失敗: ${e instanceof Error ? e.message : String(e)}`;
										});
									}
								}
								return;
							}
							if (event.target.value === 'アプリ音声（ステレオ）') {
								// Do not persist app-audio as the input source
								// until a pick actually connects: cancelling
								// the picker keeps the previous source and
								// its live connection intact. Selection screen
								// first: bare capture has no picker and returns
								// no audio on desktop (real-device NG).
								onRequestAppAudio?.();
							} else if (event.target.value.startsWith('device:') || event.target.value === 'マイク（モノラル）') {
								// Persist only after the device actually
								// connects (same rule as app-audio): saving
								// a gone/expired device first orphaned the
								// input on the next launch. Failure keeps
								// the previous source and surfaces the error.
								const nextSource = event.target.value;
								void studioEngine.connectInputDevice(track.kind, nextSource)
									.then(() => set({inputSource: nextSource}))
									.catch((e: unknown) => {
										studioEngine.lastError = `入力デバイス接続失敗: ${e instanceof Error ? e.message : String(e)}`;
									});
							} else {
								set({inputSource: event.target.value});
								void studioEngine.connectInputDevice(track.kind, event.target.value).catch(() => {});
							}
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
						{track.kind === 'extra-stereo' && asioDrivers.length > 0 && (
							<optgroup label="ASIO入力">
								{asioDrivers.map((d) => (
									<option key={d.id} value={asioSourceOf(d.id) ?? ''}>{d.name}</option>
								))}
							</optgroup>
						)}
						{track.kind === 'extra-stereo' && (
							<optgroup label="出力デバイス（ループバック）">
								<option value="device:audiooutput:default">既定の出力</option>
								{playbackDevices.filter((d) => !d.isDefault).map((d) => (
									<option key={d.id} value={`device:audiooutput:${d.id}`}>{d.name || d.id}</option>
								))}
							</optgroup>
						)}
						{track.inputSource.startsWith('device:') && track.inputSource !== 'device:audiooutput:default' && !audioDevices.some((d) => d.value === track.inputSource) && !playbackDevices.some((d) => `device:audiooutput:${d.id}` === track.inputSource) && !asioDrivers.some((d) => asioSourceOf(d.id) === track.inputSource) && (
							<option value={track.inputSource}>{track.inputSource.startsWith('device:asio:') ? '保存済みASIOドライバ（未検出）' : '保存済みデバイス（未検出）'}</option>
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

			{/* Pan: dualPan (L/R knobs) for stereo/bus/master, single knob for fixed mono.
			    Display L100/C/R100, 140px full-scale drag, center/100% snap, numeric input. */}
			<div
				style={{...sectionStyle, height: 40, display: 'flex', alignItems: 'center', gap: 4}}
				data-flx={`voice.studio2.strip.${track.id}.pan`}
			>
				{track.kind === 'extra-stereo' || track.kind === 'bus' || track.kind === 'master' ? (
					<div className="dualPan" style={{display: 'flex', alignItems: 'center', gap: 2}} data-flx={`voice.studio2.strip.${track.id}.dual-pan`}>
						<Knob label={`${track.name} Lパン`} value={track.panLeft ?? -50} min={-50} max={50} step={fineStep ? 0.5 : 1} resetValue={-50} fullScalePx={140} snapPoints={[0, -50, 50]} snapThreshold={2} onChange={(v) => set({panLeft: v})} />
						<PanValueInput label={`${track.name} Lパン`} value={track.panLeft ?? -50} onChange={(v) => set({panLeft: v})} dataFlx={`voice.studio2.strip.${track.id}.pan-left-value`} />
						<Knob label={`${track.name} Rパン`} value={track.panRight ?? 50} min={-50} max={50} step={fineStep ? 0.5 : 1} resetValue={50} fullScalePx={140} snapPoints={[0, -50, 50]} snapThreshold={2} onChange={(v) => set({panRight: v})} />
						<PanValueInput label={`${track.name} Rパン`} value={track.panRight ?? 50} onChange={(v) => set({panRight: v})} dataFlx={`voice.studio2.strip.${track.id}.pan-right-value`} />
					</div>
				) : (
					<>
						<Knob
							label={`${track.name} パン`}
							value={track.pan}
							min={-50}
							max={50}
							step={fineStep ? 0.5 : 1}
							resetValue={0}
							fullScalePx={140}
							snapPoints={[0, -50, 50]}
							snapThreshold={2}
							onChange={(v) => set({pan: v})}
						/>
						<PanValueInput label={`${track.name} パン`} value={track.pan} onChange={(v) => set({pan: v})} dataFlx={`voice.studio2.strip.${track.id}.pan-value`} />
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
				<Fader
					label={`${track.name} フェーダー`}
					valueDb={track.faderDb}
					aria-valuetext={formatDb(track.faderDb)}
					onChange={(db) => set({faderDb: db})}
					dataFlx={`voice.studio2.strip.${track.id}.fader`}
				/>
				<div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2}}>
					<button
						type="button"
						aria-label={`${track.name} クリップ表示クリア`}
						title="クリップ（0dBFSでラッチ、クリックでこのトラックだけクリア）"
						onClick={() => onClearClip?.()}
						style={{width: 8, height: 8, padding: 0, border: 'none', borderRadius: 2, background: clipLatched ? '#e5392e' : '#1b1b1d', cursor: 'pointer', flex: 'none'}}
						data-flx={`voice.studio2.strip.${track.id}.meter-clip`}
					/>
					<span style={{fontSize: 8, lineHeight: 1, fontVariantNumeric: 'tabular-nums', color: clipLatched ? '#e5392e' : '#9c9c9c', width: 32, textAlign: 'center', whiteSpace: 'nowrap'}} data-flx={`voice.studio2.strip.${track.id}.peak-value`}>
						{Number.isFinite(Math.max(peakHold.left, peakHold.right)) ? Math.max(peakHold.left, peakHold.right).toFixed(1) : '—'}
					</span>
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
									background: `linear-gradient(180deg,#e5392e 0 ${(1 - meterDbToFraction(0)) * 100}%,#f5c518 ${(1 - meterDbToFraction(0)) * 100}% ${(1 - meterDbToFraction(-6)) * 100}%,#35c759 ${(1 - meterDbToFraction(-6)) * 100}% 100%)`,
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
											background: bar.held >= 0 ? '#e5392e' : bar.held >= -6 ? '#f5c518' : '#fff',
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
					{formatFaderDb(track.faderDb)}
				</span>
				<span style={{color: '#9c9c9c'}}>dB</span>
			</div>

			{safetyTripped ? (
				<div style={{display: 'flex', alignItems: 'center', gap: 4, height: 22, background: '#5a1d1a', borderRadius: 2, padding: '0 4px'}} data-flx={`voice.studio2.strip.${track.id}.safety-valve`}>
					<span style={{flex: 1, fontSize: 9, fontWeight: 700, color: '#ffb3ab'}}>安全弁作動中</span>
					<button type="button" aria-label={`${track.name} 安全弁を手動解除`} onClick={() => onReleaseSafety?.()}
						style={{height: 16, padding: '0 6px', background: '#e5392e', color: '#fff', border: 'none', borderRadius: 2, fontSize: 9, fontWeight: 700, cursor: 'pointer'}}
						data-flx={`voice.studio2.strip.${track.id}.safety-release`}>
						解除
					</button>
				</div>
			) : null}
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
					title="入力モニター（I）: プレビューでMaster OUTを再生。既定OFF（スピーカー回り込み防止）"
					aria-pressed={track.monitor === true}
					onClick={() => set({monitor: !track.monitor})}
					style={stateButton(track.monitor === true, '#35c759', '#0c2416')}
					data-flx={`voice.studio2.strip.${track.id}.monitor`}
				>
					I
				</button>
			</div>

			{pluginPopup !== null && track.inserts[pluginPopup] && track.inserts[pluginPopup].plugin !== 'なし' && (
				<PluginPopup track={track} slot={track.inserts[pluginPopup]} index={pluginPopup} onClose={() => setPluginPopup(null)} onSlotChange={(next) => set({inserts: track.inserts.map((sl, i) => (i === pluginPopup ? next : sl))})} />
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

// Visible plugin editors: EQ III / Dyn III reference dynamic UI at 30FPS.
// Values persist in the single studio profile via updateStudioProfile and
// every value is wired to DSP in engine.makePlugin.
interface PluginParamDef {id: string; label: string; min: number; max: number; def: number; unit: string}
const PLUGIN_PARAMS: Record<string, Array<PluginParamDef>> = {
	iEQ: [
		{id: 'inputGain', label: 'Input Gain', min: -24, max: 24, def: 0, unit: 'dB'},
		{id: 'polarity', label: 'Polarity (0=Normal/1=Invert)', min: 0, max: 1, def: 0, unit: ''},
		{id: 's1on', label: 'Band 1 On', min: 0, max: 1, def: 1, unit: ''},
		{id: 's1type', label: 'Band 1 Type (0=HP/1=Peak/2=LP)', min: 0, max: 2, def: 0, unit: ''},
		{id: 's1freq', label: 'Band 1 Freq', min: 20, max: 20000, def: 100, unit: 'Hz'},
		{id: 's1gain', label: 'Band 1 Gain', min: -24, max: 24, def: 0, unit: 'dB'},
		{id: 's1q', label: 'Band 1 Q', min: 0.1, max: 18, def: 1, unit: ''},
		{id: 's2on', label: 'Band 2 On', min: 0, max: 1, def: 1, unit: ''},
		{id: 's2type', label: 'Band 2 Type (0=HP/1=Peak/2=LP)', min: 0, max: 2, def: 1, unit: ''},
		{id: 's2freq', label: 'Band 2 Freq', min: 20, max: 20000, def: 1000, unit: 'Hz'},
		{id: 's2gain', label: 'Band 2 Gain', min: -24, max: 24, def: 0, unit: 'dB'},
		{id: 's2q', label: 'Band 2 Q', min: 0.1, max: 18, def: 1, unit: ''},
		{id: 's3on', label: 'Band 3 On', min: 0, max: 1, def: 1, unit: ''},
		{id: 's3type', label: 'Band 3 Type (0=HP/1=Peak/2=LP)', min: 0, max: 2, def: 2, unit: ''},
		{id: 's3freq', label: 'Band 3 Freq', min: 20, max: 20000, def: 8000, unit: 'Hz'},
		{id: 's3gain', label: 'Band 3 Gain', min: -24, max: 24, def: 0, unit: 'dB'},
		{id: 's3q', label: 'Band 3 Q', min: 0.1, max: 18, def: 1, unit: ''},
		{id: 'outputGain', label: 'Output Gain', min: -24, max: 24, def: 0, unit: 'dB'},
	],
	iGATE: [
		{id: 'inputGain', label: 'Input Gain', min: -24, max: 24, def: 0, unit: 'dB'},
		{id: 'polarity', label: 'Polarity (0=Normal/1=Invert)', min: 0, max: 1, def: 0, unit: ''},
		{id: 'threshold', label: 'Threshold', min: -80, max: 0, def: -40, unit: 'dB'},
		{id: 'range', label: 'Range', min: -100, max: 0, def: -100, unit: 'dB'},
		{id: 'knee', label: 'Knee', min: 0, max: 40, def: 0, unit: 'dB'},
		{id: 'attack', label: 'Attack', min: 1, max: 500, def: 10, unit: 'ms'},
		{id: 'release', label: 'Release', min: 1, max: 2000, def: 200, unit: 'ms'},
		{id: 'outputGain', label: 'Output Gain', min: -24, max: 24, def: 0, unit: 'dB'},
	],
	iCOMP: [
		{id: 'inputGain', label: 'Input Gain', min: -24, max: 24, def: 0, unit: 'dB'},
		{id: 'polarity', label: 'Polarity (0=Normal/1=Invert)', min: 0, max: 1, def: 0, unit: ''},
		{id: 'threshold', label: 'Threshold', min: -60, max: 0, def: -18, unit: 'dB'},
		{id: 'ratio', label: 'Ratio', min: 1, max: 20, def: 3, unit: ':1'},
		{id: 'knee', label: 'Knee', min: 0, max: 40, def: 18, unit: 'dB'},
		{id: 'attack', label: 'Attack', min: 1, max: 500, def: 10, unit: 'ms'},
		{id: 'release', label: 'Release', min: 1, max: 2000, def: 200, unit: 'ms'},
		{id: 'makeup', label: 'Makeup Gain', min: 0, max: 24, def: 0, unit: 'dB'},
		{id: 'outputGain', label: 'Output Gain', min: -24, max: 24, def: 0, unit: 'dB'},
	],
	iLIMIT: [
		{id: 'inputGain', label: 'Input Gain', min: -24, max: 24, def: 0, unit: 'dB'},
		{id: 'polarity', label: 'Polarity (0=Normal/1=Invert)', min: 0, max: 1, def: 0, unit: ''},
		{id: 'gain', label: 'Gain', min: -60, max: 48, def: 0, unit: 'dB'},
		{id: 'ceiling', label: 'Ceiling', min: -24, max: 0, def: -1, unit: 'dB'},
		{id: 'knee', label: 'Knee', min: 0, max: 40, def: 0, unit: 'dB'},
		{id: 'attack', label: 'Attack', min: 0.01, max: 100, def: 1, unit: 'ms'},
		{id: 'release', label: 'Release', min: 1, max: 2000, def: 100, unit: 'ms'},
		{id: 'outputGain', label: 'Output Gain', min: -24, max: 24, def: 0, unit: 'dB'},
	],
};

const meterFraction = (db: number): number => Math.min(1, Math.max(0, (db + 60) / 60));

// Plugin editor popup: opened by clicking an assigned insert slot.
// Floating window over the mixer (Esc / ✕ closes). Built-ins show the
// EQ III frequency graph (drag points: freq/gain, wheel: Q) or the
// Dyn III transfer curve (drag threshold arrow, live cursor, GR meter),
// refreshed at 30FPS from the actual DSP insert metrics. VST3 slots show
// host status, authorization recovery (rescan / retry / vendor guidance)
// and open the plugin's own editor window.
const VstPopupBody: React.FC<{
	track: TrackState;
	slot: InsertSlot;
	index: number;
	onSlotChange?: (slot: InsertSlot) => void;
}> = ({track, slot, index, onSlotChange}) => {
	const [, setTick] = useState(0);
	const [editorError, setEditorError] = useState<string | null>(null);
	const [rescanning, setRescanning] = useState(false);
	const [rescanMessage, setRescanMessage] = useState<string | null>(null);
	useEffect(() => {
		const timer = window.setInterval(() => setTick((t) => t + 1), 250);
		return () => window.clearInterval(timer);
	}, []);
	const status = studioEngine.vstInsertStatus(track.id, index);
	const name = slot.plugin.replace(/^VST3:?/, '') || '未選択';
	const rescan = async () => {
		setRescanning(true);
		setRescanMessage(null);
		try {
			const catalog = await loadVst3Catalog(true);
			// Same plugin only (exact classId, else exact name): never the
			// first class in the shell, which rewired licensed slots to a
			// different inner plugin and then blamed authorization.
			const found = matchVstRescanEntry(catalog, slot);
			if (found && onSlotChange) {
				const sameClass = found.classId.toLowerCase() === (slot.vstClassId ?? '').toLowerCase() && found.path === slot.vstPath;
				onSlotChange({
					...slot,
					plugin: `VST3:${found.name}`,
					vstPath: found.path,
					vstClassId: found.classId,
					// Saved state belongs to one classId; keep it for the same
					// plugin, drop it only when the class actually changed.
					vstState: sameClass ? slot.vstState : undefined,
				});
				setRescanMessage(`再スキャンで「${found.name}」を確認しました。`);
			} else {
				setRescanMessage('再スキャンで同じプラグインが見つかりませんでした。スロットは変更していません（未認可とは判定していません）。');
			}
			studioEngine.retryVstInsert(track.id, index);
		} finally {
			setRescanning(false);
		}
	};
	const guidance =
		status?.status === 'error' || !slot.vstClassId
			? vstFailureGuidance(status?.error, Boolean(slot.vstClassId))
			: null;
	return (
		<div style={{color: '#c9c9c9', fontSize: 12, lineHeight: 1.7}}>
			<div>VST3プラグイン「{name}」</div>
			<div style={{color: '#9c9c9c'}}>
				{!status
					? 'ホストへ接続中…（ミキサーは常時経由します）'
					: status.status === 'starting'
						? 'ホストへ接続中…'
						: status.status === 'error'
							? `接続できません: ${status.error ?? '不明なエラー'}（音声は素通りし、処理しているふりはしません）`
							: `接続済み（音声処理中）。レイテンシ: ${status.latencyMs.toFixed(1)}ms（プラグイン申告 ${status.latencySamples}サンプル＋ブリッジ1024サンプル）`}
			</div>
			{guidance ? <div style={{color: '#c9a86a'}} data-flx="voice.studio2.plugin-popup.vst-guidance">{guidance.text}</div> : null}
			{rescanMessage ? <div style={{color: '#9c9c9c'}} data-flx="voice.studio2.plugin-popup.vst-rescan-message">{rescanMessage}</div> : null}
			<div style={{display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap'}}>
				<button
					type="button"
					disabled={rescanning}
					style={{padding: '6px 14px', borderRadius: 4, border: '1px solid #141415', background: '#3a3a3d', color: '#e2e2e2', fontSize: 12, cursor: 'pointer'}}
					data-flx="voice.studio2.plugin-popup.vst-rescan"
					onClick={() => void rescan()}
				>
					{rescanning ? '再スキャン中…' : '再スキャン'}
				</button>
				<button
					type="button"
					style={{padding: '6px 14px', borderRadius: 4, border: '1px solid #141415', background: '#3a3a3d', color: '#e2e2e2', fontSize: 12, cursor: 'pointer'}}
					data-flx="voice.studio2.plugin-popup.vst-retry"
					onClick={() => studioEngine.retryVstInsert(track.id, index, true)}
				>
					再試行
				</button>
				{status?.status === 'running' && status.instanceId !== null ? (
					<button
						type="button"
						style={{padding: '6px 14px', borderRadius: 4, border: '1px solid #141415', background: '#3a3a3d', color: '#e2e2e2', fontSize: 12, cursor: 'pointer'}}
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
			</div>
			{editorError ? <div style={{color: '#e57373'}}>{editorError}</div> : null}
		</div>
	);
};

// One labelled knob + numeric readout, EQ III / Dyn III style. Log taper
// for frequency / time constants so the knob travel matches perception.
const PluginKnob: React.FC<{
	label: string;
	value: number;
	min: number;
	max: number;
	def: number;
	step?: number;
	log?: boolean;
	format: (value: number) => string;
	onChange: (value: number) => void;
	disabled?: boolean;
	dataFlx: string;
}> = ({label, value, min, max, def, step = 0.1, log = false, format, onChange, disabled = false, dataFlx}) => (
	// Rotary knob (io build35: 内蔵プラグインパラメータはノブ式。
	// 縦フェーダー方式は廃止). Log taper for frequency / time
	// constants so knob travel matches perception; Alt+click reset,
	// Shift fine drag and keyboard steps come from the shared Knob.
	<div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, width: 64, flex: 'none', opacity: disabled ? 0.35 : 1, pointerEvents: disabled ? 'none' : 'auto'}}>
		<Knob
			label={label}
			value={log ? Math.log10(Math.max(min, value)) : value}
			min={log ? Math.log10(min) : min}
			max={log ? Math.log10(max) : max}
			step={log ? 0.01 : step}
			resetValue={log ? Math.log10(Math.max(min, def)) : def}
			fullScalePx={160}
			onChange={(next) => onChange(log ? Math.round(10 ** next * 100) / 100 : Math.round(next * 100) / 100)}
			data-flx={dataFlx}
		/>
		<div style={{fontSize: 10, color: '#9c9c9c', fontWeight: 700, letterSpacing: '0.04em', whiteSpace: 'nowrap'}}>{label}</div>
		<div style={{fontSize: 11, fontVariantNumeric: 'tabular-nums', background: '#1b1b1d', borderRadius: 2, padding: '1px 5px', width: 64, boxSizing: 'border-box', textAlign: 'center', whiteSpace: 'nowrap'}}>{format(value)}</div>
	</div>
);

const pluginSectionStyle: React.CSSProperties = {
	background: '#262628',
	border: '1px solid #141415',
	borderRadius: 4,
	padding: '8px 6px 6px',
};
const pluginSectionTitle: React.CSSProperties = {
	fontSize: 10,
	color: '#9c9c9c',
	fontWeight: 700,
	letterSpacing: '0.08em',
	textAlign: 'center',
	marginBottom: 6,
};

// Vertical meter (IN / OUT / GR) with dB scale ticks; fill is segmented
// green -> yellow (-6dB) -> red (0dBFS) like the strip meters.
const VerticalMeter: React.FC<{
	label: string;
	db: number;
	height?: number;
	thresholdDb?: number;
	reduction?: boolean;
	kneeDb?: number;
	dataFlx: string;
}> = ({label, db, height = 172, thresholdDb, reduction = false, kneeDb = 0, dataFlx}) => {
	const fraction = reduction ? Math.min(1, Math.abs(db) / 24) : meterFraction(db);
	return (
		<div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3}} data-flx={dataFlx}>
			<div style={{position: 'relative', width: 16, height, background: '#141416', borderRadius: 2, overflow: 'hidden'}}>
				{reduction ? (
					<div style={{position: 'absolute', top: 0, left: 0, right: 0, height: `${fraction * 100}%`, background: Math.abs(db) > kneeDb ? '#e8a13a' : '#8a6a3a'}} />
				) : (
					<div style={{position: 'absolute', bottom: 0, left: 0, right: 0, height: `${fraction * 100}%`, background: `linear-gradient(to top, #35c759 0%, #35c759 ${meterDbToFraction(-6) * 100}%, #f5c518 ${meterDbToFraction(-6) * 100}%, #e5392e 100%)`, backgroundSize: `100% ${height}px`, backgroundPosition: 'bottom'}} />
				)}
				{thresholdDb !== undefined && (
					<div style={{position: 'absolute', left: 0, right: 0, bottom: `${meterFraction(thresholdDb) * 100}%`, height: 2, background: '#f5c518'}} title={`閾値 ${thresholdDb.toFixed(1)}dB`} />
				)}
			</div>
			<div style={{fontSize: 10, color: '#9c9c9c', fontWeight: 700}}>{label}</div>
			<div style={{fontSize: 10, fontVariantNumeric: 'tabular-nums', width: 52, textAlign: 'center', whiteSpace: 'nowrap'}}>{Number.isFinite(db) ? `${db.toFixed(1)} dB` : '-∞'}</div>
		</div>
	);
};

const PluginPopup: React.FC<{
	track: TrackState;
	slot: InsertSlot;
	index: number;
	onClose: () => void;
	onSlotChange?: (slot: InsertSlot) => void;
}> = ({track, slot, index, onClose, onSlotChange}) => {
	const [values, setValues] = useState<Record<string, number>>(() => {
		const parsed = loadStudioProfile() as {pluginParams?: Record<string, number>};
		return parsed.pluginParams ?? {};
	});
	const [metrics, setMetrics] = useState({inputDb: -Infinity, outputDb: -Infinity, reductionDb: 0});
	const [clipLatched, setClipLatched] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	// Close only by pressing outside the popup (io build34): no Esc, no X.
	// Backdrop pointerdown with target===currentTarget only (add41 A):
	// press inside + release outside must stay open (click would close).
	// Dynamic behaviour fixed at 30FPS (same interval as strip meters):
	// graph cursor, IN/OUT meters and GR all read the actual DSP taps.
	useEffect(() => {
		const timer = window.setInterval(() => {
			const next = studioEngine.insertMetrics(track.id, index);
			setMetrics(next);
			if (next.outputDb >= 0 || next.inputDb >= 0) setClipLatched(true);
		}, METER_INTERVAL_MS);
		return () => window.clearInterval(timer);
	}, [track.id, index]);
	const paramKey = (id: string) => `${track.id}.${index}.${slot.plugin}.${id}`;
	const defs = PLUGIN_PARAMS[slot.plugin] ?? [];
	const defOf = (id: string): PluginParamDef =>
		defs.find((param) => param.id === id) ?? {id, label: id, min: 0, max: 1, def: 0, unit: ''};
	const getParam = (id: string, def?: number): number => values[paramKey(id)] ?? def ?? defOf(id).def;
	const setValue = (key: string, value: number) => {
		setValues((prev) => ({...prev, [key]: value}));
		// Persist through the shared profile updater so the Discord token
		// and track state are never clobbered; refresh DSP immediately.
		// A failed save must be visible here: showing the edited value
		// while the profile (and DSP refresh) kept the old one is how
		// build32 knobs looked saved, sounded unchanged, and reverted on
		// reopen with no error anywhere.
		const saved = updateStudioProfile((profile) => {
			const current = (profile.pluginParams as Record<string, number> | undefined) ?? {};
			profile.pluginParams = {...current, [key]: value};
		});
		setSaveError(saved ? null : (studioEngine.profileWriteError() ?? '設定を保存できません'));
		studioEngine.refreshPluginParams();
	};
	const setParam = (id: string, value: number) => {
		const def = defOf(id);
		setValue(paramKey(id), Math.min(def.max, Math.max(def.min, value)));
	};
	const knob = (
		id: string,
		label: string,
		format: (value: number) => string,
		options: {log?: boolean; step?: number; disabled?: boolean} = {},
	) => {
		const def = defOf(id);
		return (
			<PluginKnob
				key={id}
				label={label}
				value={getParam(id)}
				min={def.min}
				max={def.max}
				def={def.def}
				step={options.step}
				log={options.log}
				format={format}
				disabled={options.disabled}
				onChange={(value) => setParam(id, value)}
				dataFlx={`voice.studio2.plugin-popup.knob-${id}`}
			/>
		);
	};
	const fmtDb = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(1)} dB`;
	const fmtHz = (value: number) => (value >= 1000 ? `${(value / 1000).toFixed(2)} kHz` : `${Math.round(value)} Hz`);
	const fmtMs = (value: number) => `${value < 10 ? value.toFixed(2) : Math.round(value)} ms`;
	const isVst = slot.plugin.startsWith('VST3');
	const isEq = slot.plugin === 'iEQ';
	const pluginTitle = isEq
		? 'EQ'
		: slot.plugin === 'iGATE'
			? 'Gate'
			: slot.plugin === 'iCOMP'
				? 'Compressor'
				: slot.plugin === 'iLIMIT'
					? 'Limiter'
					: slot.plugin;

	// ---- EQ III graph geometry: log frequency 20Hz..20kHz, ±24dB ----
	const eqBands = [1, 2, 3].map((band) => ({
		band,
		on: getParam(`s${band}on`) >= 1,
		type: Math.round(getParam(`s${band}type`)),
		freq: getParam(`s${band}freq`),
		gain: getParam(`s${band}gain`),
		q: getParam(`s${band}q`),
	}));
	const EQ_W = 520;
	const EQ_H = 200;
	const eqPlot = {left: 38, right: 508, top: 12, bottom: 172};
	const eqX = (freq: number): number =>
		eqPlot.left + (Math.log10(Math.min(20000, Math.max(20, freq)) / 20) / 3) * (eqPlot.right - eqPlot.left);
	const eqY = (gain: number): number =>
		(eqPlot.top + eqPlot.bottom) / 2 - (Math.min(24, Math.max(-24, gain)) / 24) * ((eqPlot.bottom - eqPlot.top) / 2);
	const eqCurvePath = Array.from({length: 97}, (_, i) => {
		const freq = 20 * 10 ** ((i / 96) * 3);
		return `${i === 0 ? 'M' : 'L'}${eqX(freq).toFixed(1)},${eqY(eqResponseDb(eqBands, freq)).toFixed(1)}`;
	}).join(' ');
	const dragEqPoint = (band: number) => (event: React.PointerEvent) => {
		event.preventDefault();
		if (event.shiftKey) {
			// EQ III: Shift+click inverts the band gain.
			setParam(`s${band}gain`, -getParam(`s${band}gain`));
			return;
		}
		const svg = (event.currentTarget as Element).closest('svg');
		if (!svg) return;
		const rect = svg.getBoundingClientRect();
		const startQ = getParam(`s${band}q`);
		const startX = event.clientX;
		const move = (e: PointerEvent) => {
			if (e.ctrlKey || e.metaKey) {
				// EQ III: Ctrl+drag adjusts Q.
				setParam(`s${band}q`, startQ * 2 ** ((e.clientX - startX) / 80));
				return;
			}
			const x = ((e.clientX - rect.left) / rect.width) * EQ_W;
			const y = ((e.clientY - rect.top) / rect.height) * EQ_H;
			const freq = 20 * 10 ** (((x - eqPlot.left) / (eqPlot.right - eqPlot.left)) * 3);
			setParam(`s${band}freq`, Math.round(freq));
			// HP/LP bands have no gain in the DSP; dragging them moves
			// frequency only, so the point never promises inaudible gain.
			if (Math.round(getParam(`s${band}type`)) === 1) {
				const gain = ((eqPlot.top + eqPlot.bottom) / 2 - y) / ((eqPlot.bottom - eqPlot.top) / 2) * 24;
				setParam(`s${band}gain`, Math.round(gain * 10) / 10);
			}
		};
		const up = () => {
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
	};

	// ---- Dyn III transfer curve geometry: -60..0dB both axes ----
	const threshold = slot.plugin === 'iLIMIT' ? getParam('ceiling') : getParam('threshold');
	const dynParams = {
		kind: slot.plugin,
		threshold,
		ratio: slot.plugin === 'iCOMP' ? getParam('ratio') : 20,
		knee: getParam('knee'),
		range: getParam('range'),
	};
	const dynPlot = {left: 38, right: 508, top: 12, bottom: 172};
	const dynX = (db: number): number =>
		dynPlot.left + ((Math.min(0, Math.max(-60, db)) + 60) / 60) * (dynPlot.right - dynPlot.left);
	const dynY = (db: number): number =>
		dynPlot.bottom - ((Math.min(0, Math.max(-60, db)) + 60) / 60) * (dynPlot.bottom - dynPlot.top);
	const dynPath = Array.from({length: 61}, (_, i) => {
		const inputDb = -60 + i;
		return `${i === 0 ? 'M' : 'L'}${dynX(inputDb).toFixed(1)},${dynY(dynTransferDb(dynParams, inputDb)).toFixed(1)}`;
	}).join(' ');
	// Cursor from measured levels, referred to the curve's own in/out
	// (input gain in, makeup/output gain out) so attack overshoot shows
	// as the cursor leaving the static curve, as in Dyn III.
	const cursorIn = metrics.inputDb + getParam('inputGain');
	const cursorOut = metrics.outputDb - getParam('outputGain') - (slot.plugin === 'iCOMP' ? getParam('makeup') : 0);
	const dragThreshold = (event: React.PointerEvent) => {
		event.preventDefault();
		const svg = (event.currentTarget as Element).closest('svg');
		if (!svg) return;
		const rect = svg.getBoundingClientRect();
		const move = (e: PointerEvent) => {
			const x = ((e.clientX - rect.left) / rect.width) * EQ_W;
			const db = ((x - dynPlot.left) / (dynPlot.right - dynPlot.left)) * 60 - 60;
			setParam(slot.plugin === 'iLIMIT' ? 'ceiling' : 'threshold', Math.round(db * 10) / 10);
		};
		const up = () => {
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
	};
	const toggleButton = (active: boolean): React.CSSProperties => ({
		minWidth: 34,
		height: 22,
		padding: '0 6px',
		background: active ? '#f5c518' : '#3a3a3d',
		color: active ? '#161616' : '#d9d9d9',
		border: '1px solid #141415',
		borderRadius: 2,
		fontSize: 11,
		fontWeight: 700,
		cursor: 'pointer',
	});
	const ioSection = (
		<div style={{display: 'flex', gap: 6}}>
			<div style={pluginSectionStyle}>
				<div style={pluginSectionTitle}>INPUT</div>
				<div style={{display: 'flex', gap: 4, alignItems: 'flex-start'}}>
					{knob('inputGain', 'Input Gain', fmtDb)}
					<div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, minWidth: 58}}>
						<button
							type="button"
							aria-label="Polarity invert"
							aria-pressed={getParam('polarity') >= 1}
							title="Polarity (φ)"
							onClick={() => setParam('polarity', getParam('polarity') >= 1 ? 0 : 1)}
							style={{...toggleButton(getParam('polarity') >= 1), width: 34, height: 26}}
							data-flx="voice.studio2.plugin-popup.polarity"
						>
							φ
						</button>
						<div style={{fontSize: 10, color: '#9c9c9c', fontWeight: 700}}>Polarity</div>
						<div style={{fontSize: 11, background: '#1b1b1d', borderRadius: 2, padding: '1px 5px', minWidth: 52, textAlign: 'center'}}>
							{getParam('polarity') >= 1 ? 'Invert' : 'Normal'}
						</div>
					</div>
				</div>
			</div>
			<div style={pluginSectionStyle}>
				<div style={pluginSectionTitle}>OUTPUT</div>
				<div style={{display: 'flex', gap: 4, alignItems: 'flex-start'}}>
					{slot.plugin === 'iCOMP' ? knob('makeup', 'Makeup', fmtDb) : null}
					{knob('outputGain', 'Output Gain', fmtDb)}
				</div>
			</div>
		</div>
	);

	// Portalled to body above the mixer sheet and the settings modal
	// (STUDIO_Z.plugin): rendered inside the strip it sat in the sheet's
	// stacking/overflow context and could not receive clicks reliably.
	return createPortal(
		<div role="dialog" aria-label={`${slot.plugin} 編集`} data-flx="voice.studio2.plugin-popup"
			style={{position: 'fixed', top: 'var(--native-titlebar-height, 32px)', left: 0, right: 0, bottom: 0, zIndex: STUDIO_Z.plugin, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center'}}
			onPointerDown={(e) => { if (shouldClosePluginPopupOnPointerDown(e.target === e.currentTarget)) onClose(); }}>
			<div style={{width: 'min(96vw, 680px)', maxHeight: '92vh', overflowY: 'auto', background: '#2b2b2d', color: '#d9d9d9', borderRadius: 8, border: '1px solid rgba(255,255,255,0.16)', boxShadow: '0 16px 48px rgba(0,0,0,0.6)', padding: 14, boxSizing: 'border-box'}}>
				<div style={{display: 'flex', alignItems: 'center', height: 30, borderBottom: '1px solid #141415', marginBottom: 10}}>
					<strong style={{flex: 1, fontSize: 14}}>{isVst ? slot.plugin : pluginTitle}<span style={{color: '#9c9c9c', fontSize: 11, fontWeight: 400}}>　{track.name} インサート{index + 1}{slot.bypassed ? '（バイパス中）' : ''}</span></strong>
				</div>
				{saveError ? (
					<div style={{color: '#e57373', fontSize: 12, marginBottom: 8}} data-flx="voice.studio2.plugin-popup.save-error">
						パラメータを保存できませんでした: {saveError}（閉じると元の値に戻ります）
					</div>
				) : null}
				{isVst ? (
					<VstPopupBody track={track} slot={slot} index={index} onSlotChange={onSlotChange} />
				) : isEq ? (
					<>
						<div style={{display: 'flex', gap: 10, alignItems: 'flex-start'}} data-flx="voice.studio2.plugin-popup.io-meter">
							<VerticalMeter label="IN" db={metrics.inputDb} dataFlx="voice.studio2.plugin-popup.in-meter" />
							<svg viewBox={`0 0 ${EQ_W} ${EQ_H}`} style={{flex: 1, minWidth: 0, height: 200, background: '#1b1b1d', borderRadius: 4, touchAction: 'none'}} data-flx="voice.studio2.plugin-popup.eq-graph" role="img" aria-label="EQ 周波数グラフ (Hz / dB)（ポイントをドラッグで周波数・ゲイン、Ctrlドラッグ／ホイールでQ、Shiftクリックでゲイン反転）">
								{[12, 0, -12].map((gain) => (
									<g key={gain}>
										<line x1={eqPlot.left} y1={eqY(gain)} x2={eqPlot.right} y2={eqY(gain)} stroke={gain === 0 ? '#4a4a4d' : '#2e2e30'} />
										<text x={eqPlot.left - 4} y={eqY(gain) + 3} fill="#8f8f8f" fontSize="9" textAnchor="end">{gain > 0 ? `+${gain} dB` : `${gain} dB`}</text>
									</g>
								))}
								{[50, 100, 200, 500, 1000, 2000, 5000, 10000].map((freq) => (
									<g key={freq}>
										<line x1={eqX(freq)} y1={eqPlot.top} x2={eqX(freq)} y2={eqPlot.bottom} stroke="#2e2e30" />
										<text x={eqX(freq)} y={eqPlot.bottom + 14} fill="#8f8f8f" fontSize="9" textAnchor="middle">{freq >= 1000 ? `${freq / 1000} kHz` : `${freq} Hz`}</text>
									</g>
								))}
								<text x={eqPlot.right} y={EQ_H - 2} fill="#8f8f8f" fontSize="9" textAnchor="end">Hz</text>
								<path d={`${eqCurvePath} L${eqPlot.right},${eqY(0)} L${eqPlot.left},${eqY(0)} Z`} fill="rgba(74,144,217,0.18)" stroke="none" />
								<path d={eqCurvePath} fill="none" stroke="#4a90d9" strokeWidth="2" data-flx="voice.studio2.plugin-popup.eq-curve" />
								{eqBands.map(({band, on, type, freq, gain}) => (
									<g key={band}>
										<circle
											cx={eqX(freq)}
											cy={eqY(type === 1 ? gain : 0)}
											r="9"
											fill={on ? '#f5c518' : '#555558'}
											stroke="#141415"
											style={{cursor: 'grab'}}
											data-flx={`voice.studio2.plugin-popup.eq-point-${band}`}
											onPointerDown={dragEqPoint(band)}
											onWheel={(event) => {
												event.preventDefault();
												setParam(`s${band}q`, getParam(`s${band}q`) * (event.deltaY < 0 ? 1.2 : 1 / 1.2));
											}}
										/>
										<text x={eqX(freq)} y={eqY(type === 1 ? gain : 0) + 3} fill="#161616" fontSize="9" fontWeight="700" textAnchor="middle" pointerEvents="none">{band}</text>
									</g>
								))}
							</svg>
							<div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4}}>
								<VerticalMeter label="OUT" db={metrics.outputDb} dataFlx="voice.studio2.plugin-popup.out-meter" />
								<button type="button" aria-label="クリップ表示クリア" title="クリップ表示（クリックでクリア）" onClick={() => setClipLatched(false)}
									style={{width: 18, height: 18, borderRadius: 2, border: '1px solid #141415', background: clipLatched ? '#e5392e' : '#1b1b1d', cursor: 'pointer', padding: 0}}
									data-flx="voice.studio2.plugin-popup.clip" />
							</div>
						</div>
						<div style={{display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap'}}>
							{eqBands.map(({band, on, type}) => (
								<div key={band} style={{...pluginSectionStyle, flex: '1 1 150px', opacity: on ? 1 : 0.55}} data-flx={`voice.studio2.plugin-popup.eq-band-${band}`}>
									<div style={{display: 'flex', alignItems: 'center', gap: 4, marginBottom: 6}}>
										<button type="button" aria-label={`Band ${band} on`} aria-pressed={on} onClick={() => setParam(`s${band}on`, on ? 0 : 1)} style={toggleButton(on)} data-flx={`voice.studio2.plugin-popup.eq-band-${band}-on`}>
											{band}
										</button>
										{(['HP', 'Peak', 'LP'] as const).map((name, typeValue) => (
											<button
												key={name}
												type="button"
												aria-label={`Band ${band} type ${name}`}
												aria-pressed={type === typeValue}
												onClick={() => setParam(`s${band}type`, typeValue)}
												style={{...toggleButton(type === typeValue), flex: 1, minWidth: 0}}
												data-flx={`voice.studio2.plugin-popup.eq-band-${band}-type-${name.toLowerCase()}`}
											>
												{name}
											</button>
										))}
									</div>
									<div style={{display: 'flex', gap: 2, justifyContent: 'space-between'}}>
										{knob(`s${band}freq`, 'Freq', fmtHz, {log: true})}
										{knob(`s${band}gain`, 'Gain', fmtDb, {disabled: type !== 1})}
										{knob(`s${band}q`, 'Q', (value) => value.toFixed(2), {log: true})}
									</div>
								</div>
							))}
						</div>
						<div style={{marginTop: 6}}>{ioSection}</div>
					</>
				) : (
					<>
						<div style={{display: 'flex', gap: 10, alignItems: 'flex-start'}}>
							<div data-flx="voice.studio2.plugin-popup.io-meter">
								<VerticalMeter label="IN" db={metrics.inputDb} thresholdDb={threshold} dataFlx="voice.studio2.plugin-popup.in-meter" />
							</div>
							<svg viewBox={`0 0 ${EQ_W} ${EQ_H}`} style={{flex: 1, minWidth: 0, height: 200, background: '#1b1b1d', borderRadius: 4, touchAction: 'none'}} data-flx="voice.studio2.plugin-popup.dyn-curve" role="img" aria-label="ダイナミクス伝達カーブ (dB)（閾値矢印をドラッグ）">
								{[-60, -48, -36, -24, -12, 0].map((db) => (
									<g key={db}>
										<line x1={dynX(db)} y1={dynPlot.top} x2={dynX(db)} y2={dynPlot.bottom} stroke="#2e2e30" />
										<line x1={dynPlot.left} y1={dynY(db)} x2={dynPlot.right} y2={dynY(db)} stroke="#2e2e30" />
										<text x={dynX(db)} y={dynPlot.bottom + 14} fill="#8f8f8f" fontSize="9" textAnchor="middle">{db}</text>
										<text x={dynPlot.left - 4} y={dynY(db) + 3} fill="#8f8f8f" fontSize="9" textAnchor="end">{db}</text>
									</g>
								))}
								<text x={dynPlot.right} y={EQ_H - 2} fill="#8f8f8f" fontSize="9" textAnchor="end">Input dB → Output dB</text>
								<line x1={dynX(-60)} y1={dynY(-60)} x2={dynX(0)} y2={dynY(0)} stroke="#3a3a3d" strokeDasharray="3 3" />
								<path d={dynPath} fill="none" stroke="#4a90d9" strokeWidth="2" data-flx="voice.studio2.plugin-popup.dyn-transfer" />
								<line x1={dynX(threshold)} y1={dynPlot.top} x2={dynX(threshold)} y2={dynPlot.bottom} stroke="#f5c518" strokeDasharray="4 3" />
								<polygon
									points={`${dynX(threshold) - 8},${dynPlot.top} ${dynX(threshold) + 8},${dynPlot.top} ${dynX(threshold)},${dynPlot.top + 14}`}
									fill="#f5c518"
									style={{cursor: 'ew-resize'}}
									data-flx="voice.studio2.plugin-popup.threshold-arrow"
									onPointerDown={dragThreshold}
								/>
								<circle cx={dynX(cursorIn)} cy={dynY(cursorOut)} r="6" fill="#35c759" stroke="#141415" data-flx="voice.studio2.plugin-popup.dyn-cursor" />
							</svg>
							<div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4}}>
								<div data-flx="voice.studio2.plugin-popup.gr-meter">
									<VerticalMeter label="GR" db={metrics.reductionDb} reduction kneeDb={getParam('knee')} dataFlx="voice.studio2.plugin-popup.gr-vertical" />
								</div>
								<VerticalMeter label="OUT" db={metrics.outputDb} height={64} dataFlx="voice.studio2.plugin-popup.out-meter" />
								<button type="button" aria-label="クリップ表示クリア" title="クリップ表示（クリックでクリア）" onClick={() => setClipLatched(false)}
									style={{width: 18, height: 18, borderRadius: 2, border: '1px solid #141415', background: clipLatched ? '#e5392e' : '#1b1b1d', cursor: 'pointer', padding: 0}}
									data-flx="voice.studio2.plugin-popup.clip" />
							</div>
						</div>
						<div style={{display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap'}}>
							<div style={{...pluginSectionStyle, flex: '2 1 260px'}}>
								<div style={pluginSectionTitle}>{slot.plugin === 'iGATE' ? 'GATE' : slot.plugin === 'iLIMIT' ? 'LIMITER' : 'COMPRESSOR'}</div>
								<div style={{display: 'flex', gap: 2, justifyContent: 'space-between', flexWrap: 'wrap'}}>
									{slot.plugin === 'iLIMIT' ? knob('gain', 'Gain', fmtDb) : knob('threshold', 'Threshold', fmtDb)}
									{slot.plugin === 'iLIMIT' ? knob('ceiling', 'Ceiling', fmtDb) : null}
									{slot.plugin === 'iCOMP' ? knob('ratio', 'Ratio', (value) => `${value.toFixed(1)} : 1`, {log: true}) : null}
									{slot.plugin === 'iGATE' ? knob('range', 'Range', (value) => (value <= -100 ? '-∞ dB' : fmtDb(value))) : null}
									{knob('knee', 'Knee', (value) => `${value.toFixed(1)} dB`)}
								</div>
							</div>
							<div style={{...pluginSectionStyle, flex: '1 1 150px'}}>
								<div style={pluginSectionTitle}>TIME</div>
								<div style={{display: 'flex', gap: 2, justifyContent: 'space-between'}}>
									{knob('attack', 'Attack', fmtMs, {log: true})}
									{knob('release', 'Release', fmtMs, {log: true})}
								</div>
							</div>
						</div>
						<div style={{marginTop: 6}}>{ioSection}</div>
					</>
				)}
			</div>
		</div>,
		document.body,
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
	useEscapeLayer(true, onClose);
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
	return createPortal(
		<div role="dialog" aria-label={`${track.name} センド ${letter} Bus`} data-flx="voice.studio2.send-window"
			style={{position: 'fixed', top: 'var(--native-titlebar-height, 32px)', left: 0, right: 0, bottom: 0, zIndex: STUDIO_Z.plugin, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center'}}
			onClick={onClose}>
			<div style={{width: 208, maxWidth: '92vw', background: '#2b2b2d', color: '#d9d9d9', borderRadius: 4, border: '1px solid rgba(255,255,255,0.16)', boxShadow: '0 16px 48px rgba(0,0,0,0.6)', padding: 10, boxSizing: 'border-box'}}
				onClick={(e) => e.stopPropagation()}>
				<div style={{display: 'flex', alignItems: 'center', height: 28}}>
					<strong style={{flex: 1}}>{track.name} センド {letter} → Bus</strong>
					<button type="button" aria-label="センドウィンドウを閉じる" title="閉じる (Esc)" onClick={onClose}
						style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}}
						data-flx="voice.studio2.send-window.close">✕</button>
				</div>
				<label style={{display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, height: 32, flexWrap: 'wrap'}}>
					<span style={{width: 44}}>レベル</span>
					<input type="range" min={-60} max={12} step={fineStep ? 0.1 : 1} value={slot.levelDb}
						aria-label={`${track.name} センド ${letter} レベル`} aria-valuetext={formatDb(slot.levelDb)}
						onChange={(event) => onChange({levelDb: Number(event.target.value)})}
						onClick={(event) => { if (event.altKey) onChange({levelDb: -60}); }}
						title="Alt+クリックでリセット（-∞）、Shiftで微調整" style={{flex: 1}}
						data-flx="voice.studio2.send-window.level" />
					<span style={{width: 56, textAlign: 'right', fontVariantNumeric: 'tabular-nums'}}>{formatDb(slot.levelDb)}</span>
				</label>
				<div style={{display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, height: 36}}>
					<span style={{width: 44}}>パン</span>
					<Knob label={`${track.name} センド ${letter} パン`} value={slot.pan} min={-50} max={50}
						step={fineStep ? 0.5 : 1} resetValue={0} fullScalePx={140} snapPoints={[0, -50, 50]} snapThreshold={2} onChange={(v) => onChange({pan: v})}
						data-flx="voice.studio2.send-window.pan" />
					<PanValueInput label={`${track.name} センド ${letter} パン`} value={slot.pan} onChange={(v) => onChange({pan: v})} dataFlx="voice.studio2.send-window.pan-value" />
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
		</div>,
		document.body,
	);
};

// App-audio selection screen (実機NG: アプリ音声の選択画面がない).
// Lists shareable app windows / displays from desktopCapturer; choosing
// one connects that app's audio to the extra-stereo track through the
// armed native capture path. On web there is no source list, so the
// button hands off to the browser picker instead.
interface AppAudioSource {id: string; name: string; thumbnailDataUrl?: string; appIconDataUrl?: string}
const AppAudioPicker: React.FC<{onClose: () => void; onConnected?: () => void}> = ({onClose, onConnected}) => {
	const [sources, setSources] = useState<Array<AppAudioSource> | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [pendingId, setPendingId] = useState<string | null>(null);
	useEffect(() => {
		let cancelled = false;
		const api = getElectronAPI();
		if (!api?.getDesktopSources) {
			setSources([]);
			return;
		}
		api.getDesktopSources(['window', 'screen'])
			.then((listed) => {
				if (!cancelled) setSources(listed.filter((source) => !source.isOwnWindow));
			})
			.catch((e: unknown) => {
				if (!cancelled) setError(e instanceof Error ? e.message : String(e));
			});
		return () => {
			cancelled = true;
		};
	}, []);
	const chooseToken = useRef(0);
	const choose = async (source: AppAudioSource | null) => {
		if (pendingId) return;
		const token = ++chooseToken.current;
		setPendingId(source?.id ?? 'browser');
		setError(null);
		try {
			await studioEngine.connectAppAudio(source ? source.id : null);
			if (chooseToken.current === token) {
				// Only a successful connect becomes the saved input source.
				onConnected?.();
				onClose();
			}
			// Cancelled while connecting: cancelAppAudioConnect already
			// invalidated the pending connect, so the engine discards the
			// late completion (stops its tracks, never attaches) and any
			// previously connected extra input stays untouched.
		} catch (e) {
			if (chooseToken.current !== token) return;
			setError(e instanceof Error ? e.message : String(e));
			setPendingId(null);
		}
	};
	// Cancelling invalidates the pending engine connect (its late
	// completion is discarded by the engine) and re-enables the picker.
	const cancelChoose = () => {
		chooseToken.current += 1;
		setPendingId(null);
		studioEngine.cancelAppAudioConnect();
	};
	const closePicker = () => {
		if (pendingId !== null) cancelChoose();
		onClose();
	};
	useEscapeLayer(true, closePicker);
	return createPortal(
		<div role="dialog" aria-label="アプリ音声を選択" style={{position: 'fixed', left: 0, right: 0, top: 'var(--native-titlebar-height, 32px)', bottom: 0, zIndex: STUDIO_Z.appPicker, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center'}} onClick={closePicker} data-flx="voice.studio2.app-audio-picker">
			<div style={{width: 'min(92vw, 720px)', maxHeight: '84vh', overflowY: 'auto', background: '#2b2b2d', color: '#d9d9d9', borderRadius: 8, border: '1px solid rgba(255,255,255,0.16)', boxShadow: '0 16px 48px rgba(0,0,0,0.6)', padding: 14, boxSizing: 'border-box'}} onClick={(e) => e.stopPropagation()} data-flx="voice.studio2.app-audio-picker.panel">
				<div style={{display: 'flex', alignItems: 'center', height: 28}}>
					<strong style={{flex: 1}}>アプリ音声を選択（追加入力）</strong>
					<button type="button" aria-label="アプリ音声選択を閉じる" onClick={closePicker} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}} data-flx="voice.studio2.app-audio-picker.close">✕</button>
				</div>
				<div style={{color: '#9c9c9c', fontSize: 12, marginBottom: 10}}>音声を追加入力トラックへ送るアプリ／画面を選んでください。画面そのものは共有されません。</div>
				{error ? <div style={{color: '#ff8a80', fontSize: 12, marginBottom: 10}} data-flx="voice.studio2.app-audio-picker.error">{error}</div> : null}
				{pendingId !== null ? <button type="button" onClick={cancelChoose} style={{marginBottom: 10}} data-flx="voice.studio2.app-audio-picker.cancel">接続をキャンセル</button> : null}
				{sources === null ? (
					<div data-flx="voice.studio2.app-audio-picker.loading">読み込み中…</div>
				) : sources.length === 0 ? (
					<button type="button" disabled={pendingId !== null} onClick={() => void choose(null)} data-flx="voice.studio2.app-audio-picker.browser">ブラウザの選択画面を開く</button>
				) : (
					<div style={{display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10}} data-flx="voice.studio2.app-audio-picker.grid">
						{sources.map((source) => (
							<button key={source.id} type="button" disabled={pendingId !== null} onClick={() => void choose(source)} style={{background: '#1b1b1d', color: '#d9d9d9', border: '1px solid #141415', borderRadius: 6, padding: 8, cursor: 'pointer', textAlign: 'left'}} data-flx={`voice.studio2.app-audio-picker.source.${source.id.startsWith('screen:') ? 'screen' : 'window'}`}>
								{source.thumbnailDataUrl ? <img src={source.thumbnailDataUrl} alt="" style={{width: '100%', aspectRatio: '16 / 9', objectFit: 'cover', borderRadius: 4, display: 'block', marginBottom: 6}} /> : null}
								<div style={{fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}>{source.id.startsWith('screen:') ? `画面: ${source.name}` : source.name}</div>
								{pendingId === source.id ? <div style={{fontSize: 11, color: '#9c9c9c'}}>接続中…</div> : null}
							</button>
						))}
					</div>
				)}
			</div>
		</div>,
		document.body,
	);
};

let tracksStore: SharedStore<Array<TrackState>> | null = null;
function getTracksStore(): SharedStore<Array<TrackState>> {
	if (!tracksStore) {
		tracksStore = createSharedStore<Array<TrackState>>(loadTracks(), (next) => {
			if (!saveTracks(next)) studioEngine.lastError = 'ミキサー設定の保存に失敗しました（再起動で戻る可能性があります）';
			studioEngine.applyConfigs(next);
		});
	}
	return tracksStore;
}

export const StudioPanel: React.FC = () => {
	const [appAudioPickerOpen, setAppAudioPickerOpen] = useState(false);
	const store = getTracksStore();
	const tracks = useSyncExternalStore(store.subscribe, store.get, store.get);
	const setTracks = (updater: Array<TrackState> | ((prev: Array<TrackState>) => Array<TrackState>)) =>
		store.set(typeof updater === 'function' ? updater(store.get()) : updater);
	const [clipLatches, setClipLatches] = useState<Record<string, boolean>>({});
	// Safety-valve state is owned by the engine (latched mute, manual
	// reset only); the panel mirrors it via subscribeSafetyValve, which
	// also fires with the current state when a graph attaches.
	const [safetyState, setSafetyState] = useState(() => studioEngine.safetyValveState());
	useEffect(() => studioEngine.subscribeSafetyValve(setSafetyState), []);
	const [, setModeTick] = useState(0);
	const [peaks, setPeaks] = useState<Record<string, StereoPeak>>({});
	const [peakHolds, setPeakHolds] = useState<Record<string, StereoPeak>>({});
	const tracksRef = useRef(tracks);
	tracksRef.current = tracks;
	useEffect(() => {
		// ミキサーは常に経由する: パネル表示時にプレビューグラフを自動構築し
		// (通話中はpublishグラフへ即時反映)、有効/無効操作は存在しない。
		// Re-read the profile on open: the singleton store must not
		// overwrite newer external writes with stale tracks.
		const fresh = loadTracks();
		if (JSON.stringify(fresh) !== JSON.stringify(tracksRef.current)) {
			getTracksStore().set(fresh);
			tracksRef.current = fresh;
		}
		void studioEngine.acquirePreview(tracksRef.current)
			.then(() => setModeTick((t) => t + 1))
			.catch((e: unknown) => {
				studioEngine.lastError = e instanceof Error ? e.message : String(e);
			});
		return () => studioEngine.releasePreview();
	}, []);
	useEffect(() => {
		// Meter refresh fixed at 30 FPS; peak hold is Pro Tools Infinite
		// (never decays; click clears one strip, Alt+click clears all).
		const timer = window.setInterval(() => {
			setModeTick((t) => t + 1);
			const next: Record<string, StereoPeak> = {};
			for (const t of tracksRef.current) next[t.id] = studioEngine.peakDbfsStereo(t.id);
			setPeaks(next);
			setClipLatches((prev) => {
				const latched: Record<string, boolean> = {};
				for (const t of tracksRef.current) {
					latched[t.id] = updateClipLatch(prev[t.id] === true, Math.max(next[t.id].left, next[t.id].right));
				}
				return latched;
			});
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
	// Single owner: fixed-mono preamp mirrors VoiceSettings inputVolume.
	// External changes (settings slider / menus) flow in here; strip
	// changes flow out through VoiceSettingsCommands in onChange below.
	useEffect(
		() =>
			VoiceSettings.subscribe(() => {
				const inputVolume = VoiceSettings.getInputVolume();
				const fixedSource = fixedMonoSourceForDeviceId(VoiceSettings.getInputDeviceId());
				const current = getTracksStore().get();
				// Unrelated voice-setting changes must not rewrite the
				// profile / reapply configs: only a real volume or
				// fixed-device change (both single-owner mirrors).
				if (!current.some((t) => t.kind === 'fixed-mono' && (t.inputPreampPercent !== inputVolume || t.inputSource !== fixedSource))) return;
				getTracksStore().set(current.map((t) =>
					t.kind === 'fixed-mono' ? {...t, inputPreampPercent: inputVolume, inputSource: fixedSource} : t,
				));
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
.studio2-fader-cap:hover{background:#5a5a5e !important}
.studio2-fader-cap:active{background:#6a6a6e !important}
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
					display: 'flex',
					// 3px margin around every track (io build35).
					gap: 3,
					overflowX: 'auto',
					background: '#262628',
					borderRadius: 0,
					padding: 3,
					boxSizing: 'border-box',
					scrollbarGutter: 'stable',
				}}
				data-flx="voice.studio2.panel.strips"
			>
				{tracks.map((track) => (
					<TrackStrip
						peak={peaks[track.id]}
						peakHold={peakHolds[track.id]}
						clipLatched={clipLatches[track.id] === true}
						onClearClip={() => setClipLatches((prev) => ({...prev, [track.id]: false}))}
						safetyTripped={safetyState[track.id]?.muted === true}
						onReleaseSafety={() => studioEngine.manualResetSafetyValve(track.id)}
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
						onRequestAppAudio={() => setAppAudioPickerOpen(true)}
						data-flx={`voice.studio2.panel.strip.${track.id}`}
					/>
				))}
			</div>
			{/* Plugin editors are popups opened from insert slots (not inline). */}
			{appAudioPickerOpen && (
				<AppAudioPicker
					onClose={() => setAppAudioPickerOpen(false)}
					onConnected={() => setTracks((prev) => prev.map((t) => (t.kind === 'extra-stereo' ? {...t, inputSource: 'アプリ音声（ステレオ）'} : t)))}
					data-flx="voice.studio2.panel.app-audio-picker"
				/>
			)}
		</div>
	);
};

export default StudioPanel;


// Mixer split pane (io build31: 画面に被さる形ではなく分割可変形式).
// The app pane itself shrinks (its container height is set to the
// remaining split height and restored on close), so chat/call content
// reflows above the mixer instead of being covered by an overlay.
// Ratio is draggable from the top handle (pointer drag, double-click
// toggles 70% <-> full, arrow keys adjust) and persisted in the single
// studio profile. Same StudioPanel / same profile as settings.
export const StudioMixerOverlay: React.FC<{onClose: () => void}> = ({onClose}) => {
	const [ratio, setRatio] = useState<number>(() =>
		clampSheetRatio((loadStudioProfile() as {mixerSheetRatio?: unknown}).mixerSheetRatio),
	);
	const ratioRef = useRef(ratio);
	ratioRef.current = ratio;
	const persistRatio = (next: number) => {
		const ok = updateStudioProfile((profile) => {
			profile.mixerSheetRatio = clampSheetRatio(next);
		});
		if (!ok) studioEngine.lastError = 'ミキサー比率の保存に失敗しました';
	};
	useEscapeLayer(true, onClose);
	const titlebarHeight = () =>
		Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--native-titlebar-height')) || 32;
	const [viewportHeight, setViewportHeight] = useState(() => window.innerHeight);
	useEffect(() => {
		const onResize = () => setViewportHeight(window.innerHeight);
		window.addEventListener('resize', onResize);
		return () => window.removeEventListener('resize', onResize);
	}, []);
	const {appHeight, mixerHeight} = splitLayoutHeights(ratio, viewportHeight, titlebarHeight());
	// Split, not overlay: shrink the app container to the upper pane.
	const appElementRef = useRef<HTMLElement | null>(null);
	useEffect(() => {
		if (!appElementRef.current) {
			appElementRef.current = document.querySelector<HTMLElement>('[data-flx="app.app.app-wrapper.app-container"]');
		}
		const app = appElementRef.current;
		if (app) {
			app.style.height = `${appHeight}px`;
			app.style.minHeight = `${appHeight}px`;
		}
	}, [appHeight]);
	useEffect(
		() => () => {
			const app = appElementRef.current;
			if (app) {
				app.style.height = '';
				app.style.minHeight = '';
			}
		},
		[],
	);
	const onHandlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		event.currentTarget.setPointerCapture?.(event.pointerId);
		const move = (e: PointerEvent) => {
			setRatio(sheetRatioFromPointer(e.clientY, window.innerHeight, titlebarHeight()));
		};
		const up = () => {
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
			window.removeEventListener('pointercancel', up);
			persistRatio(ratioRef.current);
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
		window.addEventListener('pointercancel', up);
	};
	const applyRatio = (next: number) => {
		const clamped = clampSheetRatio(next);
		setRatio(clamped);
		persistRatio(clamped);
	};
	return createPortal(
		<div role="dialog" aria-label="ミキサー" style={{position: 'fixed', left: 0, right: 0, bottom: 0, height: mixerHeight, zIndex: STUDIO_Z.mixer, display: 'flex', flexDirection: 'column', background: '#262628', color: '#d9d9d9', borderTop: '1px solid rgba(255,255,255,0.18)', boxSizing: 'border-box'}} data-flx="voice.studio2.mixer-overlay">
			<style>{'[data-flx="voice.studio2.mixer-overlay"],[data-flx="voice.studio2.plugin-popup"],[data-flx="voice.studio2.send-window"],[data-flx="voice.studio2.app-audio-picker"]{-webkit-app-region:no-drag}'}</style>
			<div style={{flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column'}} data-flx="voice.studio2.mixer-overlay.bottom-sheet">
				<div
					role="slider"
					aria-label="ミキサー表示比率（ドラッグで可変、ダブルクリックで全画面/70%切替）"
					aria-valuemin={25}
					aria-valuemax={97}
					aria-valuenow={Math.round(ratio * 100)}
					aria-valuetext={`${Math.round(ratio * 100)}%`}
					tabIndex={0}
					title="ドラッグで表示比率を変更（ダブルクリックで全画面/70%）"
					onPointerDown={onHandlePointerDown}
					onDoubleClick={() => applyRatio(toggleSheetRatio(ratioRef.current))}
					onKeyDown={(event) => {
						if (event.key === 'ArrowUp') { event.preventDefault(); applyRatio(ratioRef.current + 0.05); }
						if (event.key === 'ArrowDown') { event.preventDefault(); applyRatio(ratioRef.current - 0.05); }
						if (event.key === 'Home') { event.preventDefault(); applyRatio(0.97); }
						if (event.key === 'End') { event.preventDefault(); applyRatio(0.7); }
					}}
					style={{flex: 'none', height: 18, margin: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'ns-resize', touchAction: 'none'}}
					data-flx="voice.studio2.mixer-overlay.drag-handle"
				>
					<div aria-hidden style={{width: 44, height: 4, borderRadius: 2, background: '#6f6f6f'}} />
				</div>
				<div style={{display: 'flex', alignItems: 'center', height: 32, flex: 'none', padding: '0 8px'}}>
					<button type="button" aria-label="ミキサー" aria-pressed={true} title="ミキサーを閉じる" onClick={onClose} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 14, fontWeight: 700, padding: 0, flex: 1, textAlign: 'left'}} data-flx="voice.studio2.mixer-overlay.toggle">ミキサー</button>
					<span style={{color: '#9c9c9c', fontSize: 11, marginRight: 8, width: 36, textAlign: 'right', fontVariantNumeric: 'tabular-nums', flex: 'none'}}>{Math.round(ratio * 100)}%</span>
					<button type="button" aria-label="ミキサーを閉じる" title="閉じる (Esc)" onClick={onClose} style={{border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16}} data-flx="voice.studio2.mixer-overlay.close">✕</button>
				</div>
				<div style={{flex: 1, minHeight: 0, overflowY: 'auto'}} data-flx="voice.studio2.mixer-overlay.scroll">
					<StudioPanel data-flx="voice.studio2.mixer-overlay.panel" />
				</div>
			</div>
		</div>,
		document.body,
	);
};
