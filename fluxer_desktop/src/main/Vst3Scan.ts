// SPDX-License-Identifier: AGPL-3.0-or-later

import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as path from 'node:path';
import {ipcMain} from 'electron';

// VST3 catalog + native host bridge. Discovery walks the standard VST3
// folders; each bundle (including WaveShell shells) is opened by the
// native vst3-host addon, which sets the host context before enumerating
// so shell inner plugins appear as individual Audio Module Classes with
// their class IDs. Instances are created strictly by class ID and audio
// blocks run through the real plugin process(). A shell exposing zero
// classes is reported with its stage (stage=enumerate, 0クラス) and no
// authorization verdict: zero classes also occur for stale bundles or
// host-context failures, and licensed plugins must not be labelled
// unauthorized. Such entries carry no classId and are not assignable.
export interface Vst3PluginInfo {
	name: string;
	path: string;
	classId: string;
	subCategories?: string;
	vendor?: string;
	shellName?: string;
	error?: string;
}

interface Vst3HostModule {
	enumerateClasses: ((modulePath: string) => Array<{
		name: string;
		classId: string;
		category: string;
		subCategories: string;
		vendor: string;
		version: string;
	}>) | null;
	instantiate: ((args: {
		modulePath: string;
		classId: string;
		channels: number;
		sampleRate: number;
		maxBlockSize: number;
		// Absent state is omitted (undefined), never null: the native
		// host's Option<String> fields reject JS null.
		componentState?: string;
		controllerState?: string;
	}) => {
		instanceId: number;
		name: string;
		classId: string;
		latencySamples: number;
		inputChannels: number;
		outputChannels: number;
		hasEditor: boolean;
	}) | null;
	processBlock: ((instanceId: number, channels: number, interleaved: Buffer) => Buffer) | null;
	openEditor: ((instanceId: number, title: string) => boolean) | null;
	closeEditor: ((instanceId: number) => boolean) | null;
	getState: ((instanceId: number) => {
		componentState: string | null;
		controllerState: string | null;
	}) | null;
	restartFlags: ((instanceId: number) => number) | null;
	dispose: ((instanceId: number) => boolean) | null;
}

const requireModule = createRequire(import.meta.url);
let hostModule: Vst3HostModule | null | undefined;
let hostLoadError: string | null = null;

function loadHost(): Vst3HostModule {
	if (hostModule === undefined) {
		try {
			hostModule = requireModule('@fluxer/vst3-host') as Vst3HostModule;
			if (
				!hostModule.enumerateClasses ||
				!hostModule.instantiate ||
				!hostModule.processBlock ||
				!hostModule.openEditor ||
				!hostModule.closeEditor ||
				!hostModule.getState ||
				!hostModule.restartFlags ||
				!hostModule.dispose
			) {
				hostLoadError = 'VST3ホストのネイティブモジュールが不完全です';
				hostModule = null;
			}
		} catch (error) {
			hostLoadError = `VST3ホストを読み込めません: ${error instanceof Error ? error.message : String(error)}`;
			hostModule = null;
		}
	}
	if (!hostModule) throw new Error(hostLoadError ?? 'VST3ホストを利用できません');
	return hostModule;
}

function vst3Dirs(): Array<string> {
	const dirs: Array<string> = [];
	if (process.platform === 'win32') {
		const common = process.env.CommonProgramFiles;
		const local = process.env.LOCALAPPDATA;
		if (common) dirs.push(path.join(common, 'VST3'));
		if (local) dirs.push(path.join(local, 'Programs', 'Common', 'VST3'));
	} else if (process.platform === 'darwin') {
		dirs.push('/Library/Audio/Plug-Ins/VST3');
		if (process.env.HOME) dirs.push(path.join(process.env.HOME, 'Library/Audio/Plug-Ins/VST3'));
	} else {
		if (process.env.HOME) dirs.push(path.join(process.env.HOME, '.vst3'));
		dirs.push('/usr/lib/vst3', '/usr/local/lib/vst3');
	}
	return dirs;
}

async function scanDir(dir: string, depth: number, out: Array<string>): Promise<void> {
	let entries: Array<fs.Dirent>;
	try {
		entries = await fs.promises.readdir(dir, {withFileTypes: true});
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.name.toLowerCase().endsWith('.vst3')) {
			out.push(full);
		} else if (entry.isDirectory() && depth < 3) {
			await scanDir(full, depth + 1, out);
		}
	}
}

export async function scanVst3Plugins(): Promise<Array<Vst3PluginInfo>> {
	const bundles: Array<string> = [];
	for (const dir of vst3Dirs()) await scanDir(dir, 0, bundles);
	const uniqueBundles = [...new Set(bundles)];
	const out: Array<Vst3PluginInfo> = [];
	let host: Vst3HostModule;
	try {
		host = loadHost();
	} catch (error) {
		return uniqueBundles.map((bundle) => ({
			name: path.basename(bundle).replace(/\.vst3$/i, ''),
			path: bundle,
			classId: '',
			error: error instanceof Error ? error.message : String(error),
		}));
	}
	for (const bundle of uniqueBundles) {
		const shellName = path.basename(bundle).replace(/\.vst3$/i, '');
		try {
			const classes = host.enumerateClasses!(bundle);
			if (classes.length === 0) {
				out.push({
					name: shellName,
					path: bundle,
					classId: '',
					error: 'stage=enumerate 0クラス（列挙されませんでした。認可が原因の可能性もありますが断定はできません）',
				});
				continue;
			}
			for (const cls of classes) {
				out.push({
					name: cls.name,
					path: bundle,
					classId: cls.classId,
					subCategories: cls.subCategories,
					vendor: cls.vendor,
					shellName: cls.name === shellName ? undefined : shellName,
				});
			}
		} catch (error) {
			out.push({
				name: shellName,
				path: bundle,
				classId: '',
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	// The same bundle can be found under two standard folders and a shell
	// can repeat a class; one catalog row per path+classId keeps menu keys
	// and rescan matching unambiguous.
	const seen = new Set<string>();
	const deduped = out.filter((entry) => {
		if (!entry.classId) return true;
		const key = `${entry.path.toLowerCase()}|${entry.classId.toUpperCase()}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	return deduped.sort((a, b) => a.name.localeCompare(b.name));
}

function assertInstanceId(value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
		throw new Error('VSTインスタンスIDが不正です');
	}
	return value;
}

export function registerVst3ScanHandlers(): void {
	ipcMain.handle('vst3-scan-plugins', async (): Promise<Array<Vst3PluginInfo>> => scanVst3Plugins());
	ipcMain.handle(
		'vst3-instantiate',
		async (
			_event,
			args: {
				path: string;
				classId: string;
				channels: number;
				sampleRate?: number;
				componentState?: string | null;
				controllerState?: string | null;
			},
		) => {
			// Normalize at the IPC boundary: only non-empty state
			// strings cross into the native host; null/undefined/
			// empty become an omitted field (io build35: Nullが
			// Rust String変換で失敗し全VST挿入が接続エラー化).
			if (typeof args?.path !== 'string' || !/^[0-9A-Fa-f]{32}$/.test(args?.classId ?? '')) {
				throw new Error('VSTプラグインのパス／クラスIDが不正です');
			}
			const host = loadHost();
			return host.instantiate!({
				modulePath: args.path,
				classId: args.classId,
				channels: args.channels === 1 ? 1 : 2,
				sampleRate: typeof args.sampleRate === 'number' && args.sampleRate >= 8000 && args.sampleRate <= 384000 ? args.sampleRate : 48000,
				maxBlockSize: 4096,
				componentState: typeof args.componentState === 'string' && args.componentState ? args.componentState : undefined,
				controllerState: typeof args.controllerState === 'string' && args.controllerState ? args.controllerState : undefined,
			});
		},
	);
	ipcMain.handle(
		'vst3-process',
		async (_event, args: {instanceId: number; channels: number; buffer: ArrayBuffer}) => {
			const instanceId = assertInstanceId(args?.instanceId);
			const channels = args.channels === 1 ? 1 : 2;
			if (!(args.buffer instanceof ArrayBuffer) || args.buffer.byteLength > 1024 * 1024) {
				throw new Error('VST処理ブロックが不正です');
			}
			const host = loadHost();
			const processed = host.processBlock!(instanceId, channels, Buffer.from(args.buffer));
			return processed.buffer.slice(processed.byteOffset, processed.byteOffset + processed.byteLength);
		},
	);
	ipcMain.handle('vst3-open-editor', async (_event, args: {instanceId: number; title: string}) => {
		const host = loadHost();
		return host.openEditor!(assertInstanceId(args?.instanceId), String(args?.title ?? 'VST3'));
	});
	ipcMain.handle('vst3-close-editor', async (_event, args: {instanceId: number}) => {
		const host = loadHost();
		return host.closeEditor!(assertInstanceId(args?.instanceId));
	});
	ipcMain.handle('vst3-get-state', async (_event, args: {instanceId: number}) => {
		const host = loadHost();
		return host.getState!(assertInstanceId(args?.instanceId));
	});
	ipcMain.handle('vst3-restart-flags', async (_event, args: {instanceId: number}) => {
		const host = loadHost();
		// Never report 0 for a missing export: that silently disables the
		// restartComponent re-instantiation that completes authorization.
		if (!host.restartFlags) throw new Error('VST3ホストにrestartFlagsがありません（配布経路の欠落）');
		return host.restartFlags(assertInstanceId(args?.instanceId));
	});
	ipcMain.handle('vst3-dispose', async (_event, args: {instanceId: number}) => {
		const host = loadHost();
		return host.dispose!(assertInstanceId(args?.instanceId));
	});
}
