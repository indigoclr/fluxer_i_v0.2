// SPDX-License-Identifier: AGPL-3.0-or-later

import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
	Vst3EnumeratedClass,
	Vst3HostMethod,
	Vst3HostResponse,
	Vst3InstantiateArgs,
	Vst3InstantiateResult,
	Vst3StateResult,
} from '@electron/engine/Vst3HostMain';
import {getDesktopDistributionPath} from '@electron/main/DesktopDistributionPath';
import {app, ipcMain, type UtilityProcess, utilityProcess} from 'electron';
import log from 'electron-log';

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
//
// The native host runs in a utilityProcess child (dist/engine/
// Vst3Host.cjs), never in the main process: a plugin that hangs or
// crashes (io build36: Waves editor unresponsive) must not freeze the
// app. The child is forked lazily, killed on request timeout, and
// re-forked on the next request after a crash/timeout. Public
// instanceIds are minted here monotonically and mapped to
// {generation, nativeId}, so a restarted child reusing native ids can
// never cross-wire an old instance; old-generation instances fail with
// stage=hostRestarted (dispose/closeEditor succeed best-effort, the
// editor and instance died with the old child). Crash/timeout errors
// carry stage=hostCrash/hostTimeout and no authorization verdict.
export interface Vst3PluginInfo {
	name: string;
	path: string;
	classId: string;
	subCategories?: string;
	vendor?: string;
	shellName?: string;
	error?: string;
}

// enumerate/instantiate/openEditor may legitimately wait on an
// authorization popup; processBlock is on the audio path and must fail
// fast instead of stalling every insert behind a hung plugin.
const LONG_TIMEOUT_MS = 60_000;
const PROCESS_TIMEOUT_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 10_000;
// A queued non-audio request older than this is dispatched before
// queued processBlocks, so a continuous audio stream cannot starve
// instantiate/dispose forever.
const QUEUE_AGING_MS = 500;

interface PendingRequest {
	id: number;
	method: Vst3HostMethod;
	args: unknown;
	timeoutMs: number;
	queuedAt: number;
	generation: number;
	resolve: (outcome: {result: unknown; generation: number}) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout> | null;
}

interface HostChild {
	proc: UtilityProcess;
	generation: number;
}

let child: HostChild | null = null;
let generationCounter = 0;
let nextRequestId = 1;
let nextPublicInstanceId = 1;
// Native calls are synchronous in the child, so at most one request is
// dispatched at a time and its timeout measures child execution, not
// queueing behind e.g. a 60s authorization wait. Without this, a
// processBlock queued behind instantiate would hit its 2s timeout and
// kill the child (and the authorization popup) it was waiting for.
let inFlight: PendingRequest | null = null;
const queue: Array<PendingRequest> = [];
const instances = new Map<number, {generation: number; nativeId: number}>();

function hostCrashError(exitCode: number | null): Error {
	return new Error(
		`stage=hostCrash exitCode=${exitCode ?? 'unknown'} VST3ホストプロセスが終了しました（プラグインのクラッシュ等の可能性があります。認可が原因とは断定できません）`,
	);
}

function hostTimeoutError(method: Vst3HostMethod, timeoutMs: number): Error {
	return new Error(
		`stage=hostTimeout VST3ホストが${Math.round(timeoutMs / 1000)}秒応答しなかったため再起動しました（method=${method}、プラグインのハング等の可能性があります。認可が原因とは断定できません）`,
	);
}

function hostRestartedError(): Error {
	return new Error(
		'stage=hostRestarted VST3ホストが再起動したため、このインスタンスは無効です。プラグインを再度挿入してください',
	);
}

function rejectAllPending(error: Error): void {
	const pending = inFlight === null ? [...queue] : [inFlight, ...queue];
	inFlight = null;
	queue.length = 0;
	for (const request of pending) {
		if (request.timer !== null) clearTimeout(request.timer);
		request.reject(error);
	}
}

function ensureChild(): HostChild {
	if (child !== null) return child;
	const proc = utilityProcess.fork(getDesktopDistributionPath('engine', 'Vst3Host.cjs'), [], {
		serviceName: 'Fluxer VST3 host',
		stdio: 'pipe',
		...(process.platform === 'darwin' && !app.isPackaged ? {allowLoadingUnsignedLibraries: true} : {}),
	});
	const forked: HostChild = {proc, generation: ++generationCounter};
	proc.stdout?.on('data', (chunk: Buffer) => log.info('[Vst3Host]', chunk.toString('utf8').trimEnd()));
	proc.stderr?.on('data', (chunk: Buffer) => log.warn('[Vst3Host]', chunk.toString('utf8').trimEnd()));
	proc.on('message', (message: Vst3HostResponse) => {
		if (child !== forked || inFlight === null || message?.id !== inFlight.id) return;
		const request = inFlight;
		inFlight = null;
		if (request.timer !== null) clearTimeout(request.timer);
		if (message.ok) {
			request.resolve({result: message.result, generation: request.generation});
		} else {
			request.reject(new Error(message.error));
		}
		dispatchNext();
	});
	proc.on('exit', (code) => {
		// A timeout kill nulls `child` before killing, so this only
		// fires for an unexpected exit of the current child; a stale
		// child's exit must not reject the new child's requests.
		if (child !== forked) return;
		child = null;
		log.warn('[Vst3Host] exited', code);
		rejectAllPending(hostCrashError(typeof code === 'number' ? code : null));
	});
	child = forked;
	return forked;
}

function dispatchNext(): void {
	if (inFlight !== null || queue.length === 0) return;
	const host = ensureChild();
	// Audio first, unless a non-audio request has been waiting long
	// enough that starvation is the bigger risk.
	let index = queue.findIndex((request) => request.method === 'processBlock');
	const oldest = queue[0]!;
	if (index > 0 && Date.now() - oldest.queuedAt > QUEUE_AGING_MS) index = 0;
	if (index < 0) index = 0;
	const request = queue.splice(index, 1)[0]!;
	request.generation = host.generation;
	inFlight = request;
	request.timer = setTimeout(() => {
		if (inFlight !== request) return;
		// Kill and reject everything: queued requests were waiting on
		// this child, and instances from its generation are now stale.
		// The next request re-forks.
		if (child === host) child = null;
		rejectAllPending(hostTimeoutError(request.method, request.timeoutMs));
		host.proc.kill();
	}, request.timeoutMs);
	try {
		host.proc.postMessage({id: request.id, method: request.method, args: request.args});
	} catch (error) {
		if (child === host) child = null;
		rejectAllPending(hostCrashError(null));
		host.proc.kill();
		log.warn('[Vst3Host] postMessage failed', error);
	}
}

function callHost<T>(
	method: Vst3HostMethod,
	args: unknown,
	timeoutMs: number,
): Promise<{result: T; generation: number}> {
	return new Promise((resolve, reject) => {
		queue.push({
			id: nextRequestId++,
			method,
			args,
			timeoutMs,
			queuedAt: Date.now(),
			generation: 0,
			resolve: resolve as PendingRequest['resolve'],
			reject,
			timer: null,
		});
		dispatchNext();
	});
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
	for (const bundle of uniqueBundles) {
		const shellName = path.basename(bundle).replace(/\.vst3$/i, '');
		try {
			// One bundle per request: a crash/timeout becomes this
			// bundle's error row (stage=hostCrash/hostTimeout, no
			// authorization verdict) and the next bundle re-forks
			// the child and continues the scan.
			const {result: classes} = await callHost<Array<Vst3EnumeratedClass>>(
				'enumerate',
				{modulePath: bundle},
				LONG_TIMEOUT_MS,
			);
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

// Resolves a public instanceId to the native id in the current child
// generation, or null when the instance is unknown or from a dead
// generation (its native id may already belong to another plugin).
function resolveNativeId(publicId: number): number | null {
	const entry = instances.get(publicId);
	if (!entry || child === null || entry.generation !== child.generation) return null;
	return entry.nativeId;
}

async function callInstance<T>(
	publicId: number,
	method: Vst3HostMethod,
	args: Record<string, unknown>,
	timeoutMs: number,
): Promise<T> {
	const nativeId = resolveNativeId(publicId);
	if (nativeId === null) throw hostRestartedError();
	const {result} = await callHost<T>(method, {...args, instanceId: nativeId}, timeoutMs);
	return result;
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
			const instantiateArgs: Vst3InstantiateArgs = {
				modulePath: args.path,
				classId: args.classId,
				channels: args.channels === 1 ? 1 : 2,
				sampleRate:
					typeof args.sampleRate === 'number' && args.sampleRate >= 8000 && args.sampleRate <= 384000
						? args.sampleRate
						: 48000,
				maxBlockSize: 4096,
				...(typeof args.componentState === 'string' && args.componentState
					? {componentState: args.componentState}
					: {}),
				...(typeof args.controllerState === 'string' && args.controllerState
					? {controllerState: args.controllerState}
					: {}),
			};
			const {result, generation} = await callHost<Vst3InstantiateResult>(
				'instantiate',
				instantiateArgs,
				LONG_TIMEOUT_MS,
			);
			const publicId = nextPublicInstanceId++;
			instances.set(publicId, {generation, nativeId: result.instanceId});
			return {...result, instanceId: publicId};
		},
	);
	ipcMain.handle('vst3-process', async (_event, args: {instanceId: number; channels: number; buffer: ArrayBuffer}) => {
		const instanceId = assertInstanceId(args?.instanceId);
		const channels = args.channels === 1 ? 1 : 2;
		if (!(args.buffer instanceof ArrayBuffer) || args.buffer.byteLength > 1024 * 1024) {
			throw new Error('VST処理ブロックが不正です');
		}
		const processed = await callInstance<Uint8Array>(
			instanceId,
			'processBlock',
			{channels, buffer: new Uint8Array(args.buffer)},
			PROCESS_TIMEOUT_MS,
		);
		if (!(processed instanceof Uint8Array)) {
			throw new Error('VST3ホストから不正な処理ブロックが返りました');
		}
		return processed.buffer.slice(processed.byteOffset, processed.byteOffset + processed.byteLength);
	});
	ipcMain.handle('vst3-open-editor', async (_event, args: {instanceId: number; title: string}) => {
		return callInstance<boolean>(
			assertInstanceId(args?.instanceId),
			'openEditor',
			{title: String(args?.title ?? 'VST3')},
			LONG_TIMEOUT_MS,
		);
	});
	ipcMain.handle('vst3-close-editor', async (_event, args: {instanceId: number}) => {
		const instanceId = assertInstanceId(args?.instanceId);
		// Best-effort like dispose: an old-generation editor already
		// died with its child, so closing it has succeeded.
		if (resolveNativeId(instanceId) === null) return true;
		return callInstance<boolean>(instanceId, 'closeEditor', {}, DEFAULT_TIMEOUT_MS);
	});
	ipcMain.handle('vst3-get-state', async (_event, args: {instanceId: number}) => {
		return callInstance<Vst3StateResult>(assertInstanceId(args?.instanceId), 'getState', {}, DEFAULT_TIMEOUT_MS);
	});
	ipcMain.handle('vst3-restart-flags', async (_event, args: {instanceId: number}) => {
		return callInstance<number>(assertInstanceId(args?.instanceId), 'restartFlags', {}, DEFAULT_TIMEOUT_MS);
	});
	ipcMain.handle('vst3-dispose', async (_event, args: {instanceId: number}) => {
		const instanceId = assertInstanceId(args?.instanceId);
		const nativeId = resolveNativeId(instanceId);
		instances.delete(instanceId);
		// Best-effort: an old-generation instance died with its child.
		if (nativeId === null) return true;
		const {result} = await callHost<boolean>('dispose', {instanceId: nativeId}, DEFAULT_TIMEOUT_MS);
		return result;
	});
}
