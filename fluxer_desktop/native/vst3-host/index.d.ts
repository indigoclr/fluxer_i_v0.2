// SPDX-License-Identifier: AGPL-3.0-or-later

export interface Vst3ClassInfo {
	name: string;
	classId: string;
	category: string;
	subCategories: string;
	vendor: string;
	version: string;
}

export interface Vst3InstanceInfo {
	instanceId: number;
	name: string;
	classId: string;
	latencySamples: number;
	inputChannels: number;
	outputChannels: number;
	hasEditor: boolean;
}

export declare const enumerateClasses: ((modulePath: string) => Array<Vst3ClassInfo>) | null;
export declare const instantiate:
	| ((args: {
			modulePath: string;
			classId: string;
			channels: number;
			sampleRate: number;
			maxBlockSize: number;
			componentState?: string | null;
			controllerState?: string | null;
	  }) => Vst3InstanceInfo)
	| null;
export declare const processBlock:
	| ((instanceId: number, channels: number, interleaved: Buffer) => Buffer)
	| null;
export declare const openEditor: ((instanceId: number, title: string) => boolean) | null;
export declare const closeEditor: ((instanceId: number) => boolean) | null;
export declare const getState:
	| ((instanceId: number) => {componentState: string | null; controllerState: string | null})
	| null;
export declare const restartFlags: ((instanceId: number) => number) | null;
export declare const dispose: ((instanceId: number) => boolean) | null;
export declare const loadError: Error | null;
