// SPDX-License-Identifier: AGPL-3.0-or-later

export interface EqBandShape {
	on?: boolean;
	type: number; // 0=highpass 1=peaking 2=lowpass (engine sNtype)
	freq: number;
	gain?: number;
	q?: number;
}
export function eqBandResponseDb(band: EqBandShape, freqHz: number, sampleRate?: number): number;
export function eqResponseDb(bands: Array<EqBandShape>, freqHz: number, sampleRate?: number): number;

export interface DynCurveParams {
	kind: string;
	threshold: number;
	ratio?: number;
	knee?: number;
	range?: number;
}
export function dynTransferDb(params: DynCurveParams, inputDb: number): number;

export interface VstCatalogLike {
	name: string;
	path: string;
	classId: string;
}
export function matchVstRescanEntry<T extends VstCatalogLike>(
	catalog: Array<T>,
	slot: {plugin: string; vstPath?: string; vstClassId?: string} | null | undefined,
): T | null;

export function vstFailureGuidance(
	error: string | null | undefined,
	hasClassId: boolean,
): {kind: 'missing-class-id' | 'possible-authorization' | 'host-error'; text: string};
