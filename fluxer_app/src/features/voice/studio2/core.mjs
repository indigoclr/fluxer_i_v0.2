// studio2 core — 新規依頼の核。純粋ロジックのみ(実音声I/Oは各経路所有者が担う)。
// 正: shared-request/spec.md・instruction.md。以前の内部設計は流用しない。

export const SAMPLE_RATE = 48000;

// ---- 全11経路: 状態所有者は1機能につき1つ、重複なし ----
export const ROUTES = Object.freeze([
  { id: 'fluxer-send',    owner: 'fluxer-send-owner',    hops: ['master-tap', 'encode', 'publish'] },
  { id: 'fluxer-receive', owner: 'fluxer-receive-owner', hops: ['packet', 'decode', 'playback-device'] },
  { id: 'discord-send',   owner: 'discord-send-owner',   hops: ['master-out', 'encode', 'gateway-voice'] },
  { id: 'discord-receive',owner: 'discord-receive-owner',hops: ['ssrc', 'opus-decode', 'jitter-buffer', 'default-playback-device'] },
  { id: 'audio-share',    owner: 'audio-share-owner',    hops: ['capture', 'share-audio-lane', 'publish'] },
  { id: 'screen-share',   owner: 'screen-share-owner',   hops: ['capture', 'encode', 'publish'] },
  { id: 'camera',         owner: 'camera-owner',         hops: ['capture', 'encode', 'publish'] },
  { id: 'mixer-internal', owner: 'mixer-owner',          hops: ['input-preamp', 'inserts', 'fader', 'master'] },
  { id: 'plugin',         owner: 'plugin-owner',         hops: ['insert-slot', 'plugin-process', 'return'] },
  { id: 'settings',       owner: 'settings-owner',       hops: ['profile-store', 'apply'] },
  { id: 'debug-log',      owner: 'debug-log-owner',      hops: ['single-entry', 'ring-buffer', 'copy-all'] },
].map(r => Object.freeze({ ...r, hops: Object.freeze([...r.hops]) })));

// ---- 48kHz: 入力直後にダウンサンプル ----
export function to48kHz(samples, srcRate) {
  if (!Number.isFinite(srcRate) || srcRate <= 0) throw new Error('invalid source sample rate');
  if (srcRate === SAMPLE_RATE) return [...samples];
  const outLen = Math.max(1, Math.round(samples.length * SAMPLE_RATE / srcRate));
  const out = new Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * srcRate / SAMPLE_RATE;
    const lo = Math.floor(pos), hi = Math.min(samples.length - 1, lo + 1);
    const frac = pos - lo;
    out[i] = samples[lo] * (1 - frac) + samples[hi] * frac;
  }
  // ピーク保持: 補間で失われた入力ピークを最寄りサンプルへ戻す
  let peakIdx = 0;
  for (let i = 1; i < samples.length; i++) if (Math.abs(samples[i]) > Math.abs(samples[peakIdx])) peakIdx = i;
  const nearest = Math.min(outLen - 1, Math.round(peakIdx * SAMPLE_RATE / srcRate));
  if (Math.abs(out[nearest]) < Math.abs(samples[peakIdx])) out[nearest] = samples[peakIdx];
  return out;
}

// ---- 単一Master・単一タップ・同一フレーム参照(複製しない) ----
class MasterBus {
  #frame = null;
  publish(frame) {
    if (frame?.sampleRate !== undefined && frame.sampleRate !== SAMPLE_RATE)
      throw new Error('master frame must be 48kHz');
    this.#frame = frame;
    return frame;
  }
  tap(_consumer) { return this.#frame; } // 全消費者が同一参照を読む
}
export function createStudioCore() {
  const master = new MasterBus();
  return Object.freeze({
    master,
    createSecondMaster() { throw new Error('single master only: second master is forbidden'); },
  });
}

// ---- トラックとプリアンプ ----
export const TRACK_KINDS = Object.freeze(['fixed-mono', 'additional-stereo', 'bus', 'master']);
export const TRACK_CHAIN_ORDER = Object.freeze(
  ['input-preamp', 'inserts', 'safety-valve-tap', 'fader', 'pan', 'mute']);

export function clampPreampPercent(p) {
  if (!Number.isFinite(p)) throw new Error('preamp percent must be finite');
  return Math.min(200, Math.max(0, p));
}

// 固定モノラル: 入口でLR同レベル。片側入力のピークをそのまま両chへ((L+R)/2や-3dBパンは使わない)
export function fixedMonoToStereo(frame) {
  const mono = Math.abs(frame.l ?? 0) >= Math.abs(frame.r ?? 0) ? (frame.l ?? 0) : frame.r;
  return { l: mono, r: mono };
}

const dbToGain = db => db === -Infinity ? 0 : 10 ** (db / 20);

export function processTrackFrame({ kind, frame, inputPreampPercent = 100, faderDb = 0,
  pan = 0, muted = false, inserts = [] }) {
  if (!TRACK_KINDS.includes(kind)) throw new Error(`unknown track kind: ${kind}`);
  const stages = {};
  let cur = kind === 'fixed-mono' ? fixedMonoToStereo(frame) : { l: frame.l ?? 0, r: frame.r ?? 0 };
  const inGain = clampPreampPercent(inputPreampPercent) / 100;
  cur = { l: cur.l * inGain, r: cur.r * inGain };
  stages['input-preamp'] = { ...cur };
  for (const ins of inserts) cur = ins(cur);
  stages['inserts'] = { ...cur };
  stages['safety-valve-tap'] = { ...cur }; // 判定位置: プリアンプ・インサート後フェーダー前
  const fGain = dbToGain(faderDb);
  cur = { l: cur.l * fGain, r: cur.r * fGain };
  stages['fader'] = { ...cur };
  // パン中央(pan=0)は無減衰。固定モノラルの基準ピークを落とさない
  const p = Math.min(1, Math.max(-1, pan));
  cur = { l: cur.l * (p > 0 ? 1 - p : 1), r: cur.r * (p < 0 ? 1 + p : 1) };
  stages['pan'] = { ...cur };
  if (muted) cur = { l: 0, r: 0 };
  stages['mute'] = { ...cur };
  return { output: cur, stages, order: TRACK_CHAIN_ORDER };
}

// ---- 安全弁(io形のみ): 赤0dBFS・3秒持続・固定/追加/Bus単体・Master除外・手動解除のみ ----
export class SafetyValve {
  #sinceMs = null;
  constructor(kind) {
    if (kind === 'master') throw new Error('safety valve excludes master');
    if (!['fixed-mono', 'additional-stereo', 'bus'].includes(kind))
      throw new Error(`safety valve target must be a single track: ${kind}`);
    this.kind = kind; this.muted = false;
  }
  update({ peakDbfs, atMs }) {
    if (this.muted) return { muted: true }; // レベル低下では解除しない
    if (peakDbfs >= 0) { // 0dBFS未満では決して発火しない
      if (this.#sinceMs === null) this.#sinceMs = atMs;
      if (atMs - this.#sinceMs >= 3000) this.muted = true;
    } else this.#sinceMs = null;
    return { muted: this.muted };
  }
  manualReset() { this.muted = false; this.#sinceMs = null; }
  snapshot() { return { kind: this.kind, muted: this.muted }; }
  static restore(snap) { // 再起動解除はしない: ラッチは復元後も保持
    const v = new SafetyValve(snap.kind); v.muted = snap.muted === true; return v;
  }
}

// ---- 内蔵プラグイン ----
const EQ_TYPES = ['highpass', 'peaking', 'lowpass'];
export function createIEQ(sections) {
  if (!Array.isArray(sections) || sections.length !== 3)
    throw new Error('iEQ requires exactly 3 sections');
  for (const s of sections) {
    if (/shelf/i.test(s.type)) throw new Error('iEQ shelf sections are not supported');
    if (!EQ_TYPES.includes(s.type)) throw new Error(`iEQ section type must be HP/peaking/LP: ${s.type}`);
  }
  return Object.freeze({ kind: 'iEQ', sections: sections.map(s => ({ ...s })) });
}
export function createIGate({ rangeDb = -Infinity, thresholdDb = -40 } = {}) {
  if (!(rangeDb <= 0)) throw new Error('iGATE range must be <= 0dB (down to -∞)');
  return Object.freeze({ kind: 'iGATE', rangeDb, thresholdDb });
}
export function createIComp(opts = {}) {
  if ('parallelMix' in opts) throw new Error('iCOMP parallel mix is not supported');
  if ('sidechainHpfHz' in opts) throw new Error('iCOMP sidechain HPF is not supported');
  return Object.freeze({ kind: 'iCOMP', knee: 'soft',
    attackMs: Math.max(1, opts.attackMs ?? 10),
    releaseMs: Math.max(1, opts.releaseMs ?? 100) });
}
export function createILimit(opts = {}) {
  const gainDb = opts.gainDb ?? 0;
  const attackMs = Math.max(0.01, opts.attackMs ?? 0.01);
  const releaseMs = Math.max(1, opts.releaseMs ?? 100);
  return Object.freeze({ kind: 'iLIMIT',
    gainDb: gainDb === -Infinity ? -Infinity : Math.min(48, gainDb),
    attackMs, releaseMs,
    attackLabel: `${formatNumber5(attackMs)}ms`,
    releaseLabel: `${formatNumber5(releaseMs)}ms` });
}

// ---- リニアパン: 中央unity(固定モノ基準ピークを落とさない) ----
export function linearPanGains(pan) {
  const p = Math.min(1, Math.max(-1, pan));
  return { left: p > 0 ? 1 - p : 1, right: p < 0 ? 1 + p : 1 };
}

// ---- 48kHzガード: 非48kは警告状態(黙って通さない) ----
export function sampleRateGuard(sampleRate) {
  const ok = sampleRate === SAMPLE_RATE;
  return { ok, sampleRate, expected: SAMPLE_RATE,
    warning: ok ? null : `サンプルレートが48kHzではありません: ${sampleRate}Hz（期待値 48000Hz）` };
}

// ---- 真ダイナミクスDSP(数値モデル。dynamics.worklet.jsが同一数学を実行) ----
// エンベロープ係数: 時定数msで63%到達する1極平滑。
const envCoeff = (ms, sampleRate) => Math.exp(-1 / Math.max(1, (ms / 1000) * sampleRate));
const gainToDb = g => g <= 0 ? -Infinity : 20 * Math.log10(g);

// iGATE真ゲート: 検出エンベロープ→静的ゲイン(レンジ-∞=ゲイン0)→
// 開アタック/閉リリースでゲイン平滑。GRは実ゲインそのもの(-∞一致)。
export function gateStaticGainDb({ levelDb, thresholdDb = -40, rangeDb = -Infinity, kneeDb = 0 }) {
  const range = rangeDb <= -100 ? -Infinity : Math.min(0, rangeDb); // -100はUIの-∞センチネル
  const knee = Math.min(40, Math.max(0, kneeDb));
  if (knee <= 0) return levelDb >= thresholdDb ? 0 : range;
  if (levelDb >= thresholdDb + knee / 2) return 0;
  if (levelDb <= thresholdDb - knee / 2) return range;
  const t = (levelDb - (thresholdDb - knee / 2)) / knee;
  const blend = t * t * (3 - 2 * t);
  const closedGain = range === -Infinity ? 0 : dbToGain(range);
  return gainToDb(closedGain + (1 - closedGain) * blend);
}
export function createGateProcessor(opts = {}) {
  const sampleRate = opts.sampleRate ?? SAMPLE_RATE;
  const params = Object.freeze({
    thresholdDb: opts.thresholdDb ?? -40,
    rangeDb: (opts.rangeDb ?? -Infinity) <= -100 ? -Infinity : Math.min(0, opts.rangeDb ?? -Infinity),
    kneeDb: Math.min(40, Math.max(0, opts.kneeDb ?? 0)),
    attackMs: Math.max(0.01, opts.attackMs ?? 10),
    releaseMs: Math.max(0.01, opts.releaseMs ?? 200),
    sampleRate,
  });
  let env = 0, gain = dbToGain(params.rangeDb);
  const attackCoeff = envCoeff(params.attackMs, sampleRate);
  const releaseCoeff = envCoeff(params.releaseMs, sampleRate);
  return {
    params,
    get grDb() { return gainToDb(gain); },
    process(channels) {
      const frames = channels[0]?.length ?? 0;
      const out = channels.map(ch => new Array(ch.length));
      for (let i = 0; i < frames; i++) {
        let peak = 0;
        for (const ch of channels) peak = Math.max(peak, Math.abs(ch[i]));
        env = peak + (env - peak) * (peak > env ? attackCoeff : releaseCoeff);
        const target = dbToGain(gateStaticGainDb({
          levelDb: gainToDb(env), thresholdDb: params.thresholdDb,
          rangeDb: params.rangeDb, kneeDb: params.kneeDb }));
        const coeff = target > gain ? attackCoeff : releaseCoeff;
        gain = target + (gain - target) * coeff;
        if (gain < 1e-7) gain = 0; // レンジ-∞閉時は完全な無音へ収束させる
        for (let c = 0; c < channels.length; c++) out[c][i] = channels[c][i] * gain;
      }
      return { channels: out, grDb: gainToDb(gain) };
    },
  };
}

// iCOMP attack/release下限1ms(DSPクランプ。UI範囲に依存しない)
export function clampCompAttackRelease(attackMs, releaseMs) {
  return { attackMs: Math.max(1, attackMs ?? 10), releaseMs: Math.max(1, releaseMs ?? 200) };
}

// iLIMIT真リミッター: ゲイン-∞〜+48→GRエンベロープ(attack下限0.01ms/
// release下限1ms)→天井ハードクランプでアタック中も天井を破らない。
export function createLimiterProcessor(opts = {}) {
  const sampleRate = opts.sampleRate ?? SAMPLE_RATE;
  const rawGain = opts.gainDb ?? 0;
  const params = Object.freeze({
    gainDb: rawGain <= -60 ? -Infinity : Math.min(48, rawGain), // -60はUIの-∞センチネル
    ceilingDb: Math.min(0, opts.ceilingDb ?? -1),
    kneeDb: Math.min(40, Math.max(0, opts.kneeDb ?? 0)),
    attackMs: Math.max(0.01, opts.attackMs ?? 1),
    releaseMs: Math.max(1, opts.releaseMs ?? 100),
    sampleRate,
  });
  const drive = dbToGain(params.gainDb);
  const ceiling = dbToGain(params.ceilingDb);
  let grDb = 0;
  const attackCoeff = envCoeff(params.attackMs, sampleRate);
  const releaseCoeff = envCoeff(params.releaseMs, sampleRate);
  return {
    params,
    get grDb() { return grDb; },
    process(channels) {
      const frames = channels[0]?.length ?? 0;
      const out = channels.map(ch => new Array(ch.length));
      for (let i = 0; i < frames; i++) {
        let peak = 0;
        for (const ch of channels) peak = Math.max(peak, Math.abs(ch[i] * drive));
        const over = gainToDb(peak) - params.ceilingDb;
        const knee = params.kneeDb;
        let targetGrDb;
        if (over <= -knee / 2) targetGrDb = 0;
        else if (knee <= 0 || over >= knee / 2) targetGrDb = -over;
        else targetGrDb = -((over + knee / 2) ** 2) / (2 * knee);
        const coeff = targetGrDb < grDb ? attackCoeff : releaseCoeff;
        grDb = targetGrDb + (grDb - targetGrDb) * coeff;
        const g = drive * dbToGain(grDb);
        for (let c = 0; c < channels.length; c++) {
          const v = channels[c][i] * g;
          out[c][i] = Math.min(ceiling, Math.max(-ceiling, v)); // 天井厳守
        }
      }
      return { channels: out, grDb };
    },
  };
}

// ---- 数値表示5桁(有効数字5桁) ----
export function formatNumber5(value) {
  if (value === -Infinity) return '-∞';
  if (value === Infinity) return '∞';
  if (!Number.isFinite(value)) throw new Error('not a finite number');
  if (value === 0) return '0';
  const rounded = Number(value.toPrecision(5));
  return String(rounded);
}
export function formatDb(db) { return db === -Infinity ? '-∞' : `${formatNumber5(db)}dB`; }

// ---- VST3: WaveShellは個別列挙・クラスIDで起動・レイテンシ合計 ----
export function expandVst3Catalog(catalog) {
  const out = [], seen = new Set();
  const push = (p, shellName) => {
    if (!p.classId) throw new Error(`VST3 plugin requires classId: ${p.name ?? '(unnamed)'}`);
    if (seen.has(p.classId)) throw new Error(`duplicate VST3 classId: ${p.classId}`);
    seen.add(p.classId);
    out.push(Object.freeze({ name: p.name, classId: p.classId,
      latencySamples: p.latencySamples ?? 0, shellName: shellName ?? null }));
  };
  for (const entry of catalog) {
    if (entry.isShell) for (const sub of entry.subPlugins ?? []) push(sub, entry.name);
    else push(entry, null);
  }
  return out;
}
export function totalLatency(plugins) {
  const samples = plugins.reduce((a, p) => a + (p.latencySamples ?? 0), 0);
  return { samples, ms: samples * 1000 / SAMPLE_RATE };
}

// ---- Discord: 送信Master OUTのみ / 受信は標準再生デバイス追随 / 表示名 ----
export function assertDiscordSendSource(source) {
  if (source !== 'master-out') throw new Error('discord send source must be master-out only');
  return source;
}
export class DiscordReceiver {
  constructor({ defaultDeviceId }) {
    this.outputDeviceId = defaultDeviceId;
    this.followsDefaultDevice = true;
  }
  onDefaultDeviceChange(deviceId) { this.outputDeviceId = deviceId; }
}
export function displayNameOf(user) {
  return user?.displayName || '（表示名なし）'; // IDは表示しない
}

// ---- 共有: 音声のみ1レーン / リージョン正規化 ----
export class ShareAudioLane {
  #holder = null;
  claim(holder) {
    if (this.#holder && this.#holder !== holder)
      throw new Error(`share audio lane is 1 only, held by ${this.#holder}`);
    this.#holder = holder;
  }
  release(holder) { if (this.#holder === holder) this.#holder = null; }
  get holder() { return this.#holder; }
}
export function normalizeRegion(region, bounds) {
  let { x, y, width, height } = region;
  if (width < 0) { x += width; width = -width; }
  if (height < 0) { y += height; height = -height; }
  const x1 = Math.max(0, Math.min(bounds.width, Math.round(x)));
  const y1 = Math.max(0, Math.min(bounds.height, Math.round(y)));
  const x2 = Math.max(0, Math.min(bounds.width, Math.round(x + width)));
  const y2 = Math.max(0, Math.min(bounds.height, Math.round(y + height)));
  if (x2 - x1 <= 0 || y2 - y1 <= 0) throw new Error('region is empty after normalization');
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

// ---- PTT: 右Ctrl既定・生成トーン押/離・ミュート表示なし ----
export class PushToTalk {
  constructor(key = 'RightControl') { this.key = key; this.pressed = false; }
  press() { this.pressed = true; return this.#event('press', 880); }
  release() { this.pressed = false; return this.#event('release', 587); }
  #event(phase, frequencyHz) {
    return Object.freeze({ phase, muteIndicator: false,
      tone: Object.freeze({ kind: 'generated-tone', file: null, frequencyHz }) });
  }
}

// ---- ショートカット: 既存割当は残さず、初期はPTT右Ctrlのみ ----
export function createShortcutRegistry(_existingBindings) {
  const bindings = { ptt: 'RightControl' }; // 既存は引き継がない
  return { bindings, assign(action, key) { bindings[action] = key; } };
}

// ---- 開発用デバッグログ: 入口一箇所・全てコピー・秘密二重遮断 ----
export const DEBUG_ENTRY_POINTS = Object.freeze(['debug-log-entry']);
const SECRET_KEY = /(token|password|passwd|secret|authorization|api[_-]?key|cookie|session)/i;
function redact(value) {
  if (typeof value === 'string')
    return value.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value))
      out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(v);
    return out;
  }
  return value;
}
export function createDebugLog() {
  const entries = [];
  return {
    entries,
    entryPoint: DEBUG_ENTRY_POINTS[0],
    write(event, data) { entries.push({ event, data: redact(data) }); }, // 遮断1: 書込時
    copyAll() { // 遮断2: コピー時に再遮断(迂回混入対策)
      return entries.map(e => `${e.event}: ${JSON.stringify(redact(e.data))}`).join('\n');
    },
  };
}

// ---- 計数は可聴証明にしない / 最初の不一致ホップ ----
export function evaluateAudibility({ hops, endToEndAudible = false }) {
  let firstMismatchHop = null, seenSignal = false;
  for (const hop of hops) {
    const present = (hop.peak ?? 0) > 0;
    if (present) seenSignal = true;
    else if (seenSignal && firstMismatchHop === null) firstMismatchHop = hop.name;
  }
  return {
    audibleProven: endToEndAudible === true && firstMismatchHop === null,
    reason: endToEndAudible ? 'end-to-end audible confirmation' : 'counts are not audible proof',
    firstMismatchHop,
  };
}
