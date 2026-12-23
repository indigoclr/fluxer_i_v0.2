// SPDX-License-Identifier: AGPL-3.0-or-later

import {createRequire} from 'node:module';

// VST3 native host child process (Electron utilityProcess). The native
// vst3-host addon and every plugin it loads run here, never in the main
// process: a plugin that hangs or crashes (io build36: Waves editor
// unresponsive) can then only take this process down, and the main-side
// client in Vst3Scan.ts kills/restarts it on timeout or exit. Calls are
// synchronous native calls, so requests are handled one at a time in
// arrival order; while a plugin blocks (e.g. an authorization popup),
// no reply is sent and the main side decides by timeout. A hang or
// crash says nothing about authorization state and must not be reported
// as an authorization verdict.
export type Vst3HostMethod =
	| 'enumerate'
	| 'instantiate'
	| 'processBlock'
	| 'openEditor'
	| 'closeEditor'
	| 'getState'
	| 'restartFlags'
	| 'dispose';

export interface Vst3HostRequest {
	id: number;
	method: Vst3HostMethod;
	args: unknown;
}

export type Vst3HostResponse = {id: number; ok: true; result: unknown} | {id: number; ok: false; error: string};

export interface Vst3EnumeratedClass {
	name: string;
	classId: string;
	category: string;
	subCategories: string;
	vendor: string;
	version: string;
}

export interface Vst3InstantiateArgs {
	modulePath: string;
	classId: string;
	channels: number;
	sampleRate: number;
	maxBlockSize: number;
	// Absent state is omitted (undefined), never null: the native
	// host's Option<String> fields reject JS null.
	componentState?: string;
	controllerState?: string;
}

export interface Vst3InstantiateResult {
	instanceId: number;
	name: string;
	classId: string;
	latencySamples: number;
	inputChannels: number;
	outputChannels: number;
	hasEditor: boolean;
}

export interface Vst3StateResult {
	componentState: string | null;
	controllerState: string | null;
}

interface Vst3HostModule {
	enumerateClasses: ((modulePath: string) => Array<Vst3EnumeratedClass>) | null;
	instantiate: ((args: Vst3InstantiateArgs) => Vst3InstantiateResult) | null;
	processBlock: ((instanceId: number, channels: number, interleaved: Buffer) => Buffer) | null;
	openEditor: ((instanceId: number, title: string) => boolean) | null;
	closeEditor: ((instanceId: number) => boolean) | null;
	getState: ((instanceId: number) => Vst3StateResult) | null;
	restartFlags: ((instanceId: number) => number) | null;
	dispose: ((instanceId: number) => boolean) | null;
}

let hostModule: Vst3HostModule | null | undefined;
let hostLoadError: string | null = null;

function loadHost(): Vst3HostModule {
	if (hostModule === undefined) {
		try {
			// This file is bundled to CJS (dist/engine/Vst3Host.cjs),
			// where the ambient require resolves @fluxer/vst3-host from
			// the app node_modules; createRequire is the ESM fallback.
			const requireModule = typeof require === 'function' ? require : createRequire(import.meta.url);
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

function dispatch(request: Vst3HostRequest): unknown {
	const host = loadHost();
	switch (request.method) {
		case 'enumerate': {
			const args = request.args as {modulePath: string};
			return host.enumerateClasses!(args.modulePath);
		}
		case 'instantiate': {
			const args = request.args as Vst3InstantiateArgs;
			// Rebuild the argument object so absent state stays an
			// omitted field even if a null ever crosses the port.
			return host.instantiate!({
				modulePath: args.modulePath,
				classId: args.classId,
				channels: args.channels,
				sampleRate: args.sampleRate,
				maxBlockSize: args.maxBlockSize,
				...(typeof args.componentState === 'string' && args.componentState
					? {componentState: args.componentState}
					: {}),
				...(typeof args.controllerState === 'string' && args.controllerState
					? {controllerState: args.controllerState}
					: {}),
			});
		}
		case 'processBlock': {
			const args = request.args as {instanceId: number; channels: number; buffer: Uint8Array};
			const input = Buffer.from(args.buffer.buffer, args.buffer.byteOffset, args.buffer.byteLength);
			const processed = host.processBlock!(args.instanceId, args.channels, input);
			// Reply with an exact-size Uint8Array copy; Buffer pool
			// offsets must not leak into the structured clone.
			return Uint8Array.from(processed);
		}
		case 'openEditor': {
			const args = request.args as {instanceId: number; title: string};
			return host.openEditor!(args.instanceId, args.title);
		}
		case 'closeEditor': {
			const args = request.args as {instanceId: number};
			return host.closeEditor!(args.instanceId);
		}
		case 'getState': {
			const args = request.args as {instanceId: number};
			return host.getState!(args.instanceId);
		}
		case 'restartFlags': {
			const args = request.args as {instanceId: number};
			// Never report 0 for a missing export: that silently
			// disables the restartComponent re-instantiation that
			// completes authorization.
			if (!host.restartFlags) throw new Error('VST3ホストにrestartFlagsがありません（配布経路の欠落）');
			return host.restartFlags(args.instanceId);
		}
		case 'dispose': {
			const args = request.args as {instanceId: number};
			return host.dispose!(args.instanceId);
		}
	}
}

interface ParentPortLike {
	on(event: 'message', listener: (event: {data: unknown}) => void): void;
	postMessage(message: unknown): void;
}

function main(): void {
	const parentPort = (process as unknown as {parentPort?: ParentPortLike}).parentPort;
	if (!parentPort) return;
	parentPort.on('message', (event) => {
		const request = event.data as Vst3HostRequest;
		if (typeof request?.id !== 'number' || typeof request?.method !== 'string') return;
		let response: Vst3HostResponse;
		try {
			response = {id: request.id, ok: true, result: dispatch(request)};
		} catch (error) {
			response = {
				id: request.id,
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
		parentPort.postMessage(response);
	});
	process.on('disconnect', () => process.exit(0));
}

main();
