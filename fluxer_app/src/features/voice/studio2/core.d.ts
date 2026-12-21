export const SAMPLE_RATE: 48000;
export interface RouteDef { id: string; owner: string; hops: readonly string[] }
export const ROUTES: readonly RouteDef[];
export function to48kHz(samples: number[], srcRate: number): number[];
export interface StereoFrame { l: number; r: number; sampleRate?: number }
export interface MasterBus { publish(frame: unknown): unknown; tap(consumer: string): unknown }
export function createStudioCore(): { master: MasterBus; createSecondMaster(): never };
export const TRACK_KINDS: readonly string[];
export const TRACK_CHAIN_ORDER: readonly string[];
export function clampPreampPercent(p: number): number;
export function fixedMonoToStereo(frame: Partial<StereoFrame>): StereoFrame;
export function processTrackFrame(opts: {
  kind: string; frame: Partial<StereoFrame>; inputPreampPercent?: number;
  faderDb?: number; pan?: number; muted?: boolean;
  inserts?: Array<(f: StereoFrame) => StereoFrame>;
}): { output: StereoFrame; stages: Record<string, StereoFrame>; order: readonly string[] };
export class SafetyValve {
  constructor(kind: string); kind: string; muted: boolean;
  update(x: { peakDbfs: number; atMs: number }): { muted: boolean };
  manualReset(): void; snapshot(): { kind: string; muted: boolean };
  static restore(snap: { kind: string; muted: boolean }): SafetyValve;
}
export function createIEQ(sections: Array<{ type: string }>): Readonly<{ kind: string; sections: object[] }>;
export function createIGate(opts?: { rangeDb?: number; thresholdDb?: number }): Readonly<{ kind: string; rangeDb: number; thresholdDb: number }>;
export function createIComp(opts?: Record<string, unknown>): Readonly<{ kind: string; knee: 'soft'; attackMs: number; releaseMs: number }>;
export function createILimit(opts?: { gainDb?: number; attackMs?: number; releaseMs?: number }):
  Readonly<{ kind: string; gainDb: number; attackMs: number; releaseMs: number; attackLabel: string; releaseLabel: string }>;
export function linearPanGains(pan: number): { left: number; right: number };
export function sampleRateGuard(sampleRate: number):
  { ok: boolean; sampleRate: number; expected: number; warning: string | null };
export function gateStaticGainDb(opts: {
  levelDb: number; thresholdDb?: number; rangeDb?: number; kneeDb?: number;
}): number;
export interface GateProcessor {
  params: Readonly<{ thresholdDb: number; rangeDb: number; kneeDb: number; attackMs: number; releaseMs: number; sampleRate: number }>;
  readonly grDb: number;
  process(channels: number[][]): { channels: number[][]; grDb: number };
}
export function createGateProcessor(opts?: {
  thresholdDb?: number; rangeDb?: number; kneeDb?: number;
  attackMs?: number; releaseMs?: number; sampleRate?: number;
}): GateProcessor;
export function clampCompAttackRelease(attackMs?: number, releaseMs?: number):
  { attackMs: number; releaseMs: number };
export interface LimiterProcessor {
  params: Readonly<{ gainDb: number; ceilingDb: number; kneeDb: number; attackMs: number; releaseMs: number; sampleRate: number }>;
  readonly grDb: number;
  process(channels: number[][]): { channels: number[][]; grDb: number };
}
export function createLimiterProcessor(opts?: {
  gainDb?: number; ceilingDb?: number; kneeDb?: number;
  attackMs?: number; releaseMs?: number; sampleRate?: number;
}): LimiterProcessor;
export function formatNumber5(value: number): string;
export function formatDb(db: number): string;
export interface Vst3Plugin { name: string; classId: string; latencySamples: number; shellName: string | null }
export function expandVst3Catalog(catalog: unknown[]): Vst3Plugin[];
export function totalLatency(plugins: Array<{ latencySamples?: number }>): { samples: number; ms: number };
export function assertDiscordSendSource(source: string): string;
export class DiscordReceiver {
  constructor(opts: { defaultDeviceId: string });
  outputDeviceId: string; followsDefaultDevice: boolean;
  onDefaultDeviceChange(deviceId: string): void;
}
export function displayNameOf(user: { id?: string; displayName?: string }): string;
export class ShareAudioLane { claim(holder: string): void; release(holder: string): void; readonly holder: string | null }
export function normalizeRegion(region: { x: number; y: number; width: number; height: number },
  bounds: { width: number; height: number }): { x: number; y: number; width: number; height: number };
export class PushToTalk {
  constructor(key?: string); key: string; pressed: boolean;
  press(): Readonly<{ phase: string; muteIndicator: false; tone: Readonly<{ kind: string; file: null; frequencyHz: number }> }>;
  release(): Readonly<{ phase: string; muteIndicator: false; tone: Readonly<{ kind: string; file: null; frequencyHz: number }> }>;
}
export function createShortcutRegistry(existing?: unknown):
  { bindings: Record<string, string>; assign(action: string, key: string): void };
export const DEBUG_ENTRY_POINTS: readonly string[];
export function createDebugLog(): {
  entries: Array<{ event: string; data: unknown }>; entryPoint: string;
  write(event: string, data: unknown): void; copyAll(): string;
};
export function evaluateAudibility(opts: {
  hops: Array<{ name: string; count?: number; peak?: number }>; endToEndAudible?: boolean;
}): { audibleProven: boolean; reason: string; firstMismatchHop: string | null };
