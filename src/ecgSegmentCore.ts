/**
 * Turns the OpenECG frame model's per-sample waves (P / QRS / T) into the app's
 * cycle marks. Pure functions, no model or DOM: `infer` is injected, so this runs
 * the same in the worker and in a test.
 */

/** Sample rate and window length the model was trained on. */
export const MODEL_FS = 500;
export const MODEL_LEN = 5000;

/** Samples (1 s) of each interior window edge not trusted: the model is weakest at its borders. */
const MARGIN = 500;
const STEP = MODEL_LEN - 2 * MARGIN;
/** Runs shorter than this (12 ms) are model flicker, not a wave. */
const MIN_RUN = 6;

/** Model class ids (0 is "other": the gaps between waves). */
const WAVE_P = 1;
const WAVE_QRS = 2;
const WAVE_T = 3;
const WAVE_PACED = 4;

/** Beat-head class id for a ventricular beat; rhythm-head class id for a ventricular rhythm. */
const BEAT_VENTRICULAR = 2;
const RHYTHM_VENTRICULAR = 5;
/** Samples (300 ms) either side of a ventricular beat in which a "P" is a misread of the wide complex. */
const GUARD = 150;
/** A stretch the rhythm head calls ventricular must last this long (1 s) to count. */
const MIN_VENT_RHYTHM = 500;
/** Ventricular beats further apart than this (1.5 s) are not "back to back". */
const MAX_VT_RR = 750;

/** Indices into CYCLE_MARKS (P, PR, QRS, ST, T, TP). */
const M_P = 0;
const M_PR = 1;
const M_QRS = 2;
const M_ST = 3;
const M_T = 4;
const M_TP = 5;

/** One class id per sample from each of the model's three heads. */
export type Labels = { frame: Uint8Array; beat: Uint8Array; rhythm: Uint8Array };
export type Infer = (window: Float32Array) => Promise<Labels>;

/** Resample to `outLen` samples: linear when growing, box-average when shrinking. */
export function resample(src: Float32Array, outLen: number): Float32Array {
  const out = new Float32Array(outLen);
  const n = src.length;
  if (n === 0 || outLen === 0) return out;
  const ratio = n / outLen;
  if (ratio > 1) {
    for (let i = 0; i < outLen; i++) {
      const a = i * ratio;
      const b = Math.min(n, (i + 1) * ratio);
      let sum = 0;
      let w = 0;
      for (let j = Math.floor(a); j < Math.ceil(b); j++) {
        const lo = Math.max(a, j);
        const hi = Math.min(b, j + 1);
        const wt = Math.max(0, hi - lo);
        sum += src[j]! * wt;
        w += wt;
      }
      out[i] = w > 0 ? sum / w : src[Math.min(n - 1, Math.floor(a))]!;
    }
    return out;
  }
  const last = n - 1;
  for (let i = 0; i < outLen; i++) {
    const p = outLen > 1 ? (i / (outLen - 1)) * last : 0;
    const i0 = Math.floor(p);
    const i1 = Math.min(last, i0 + 1);
    out[i] = src[i0]! * (1 - (p - i0)) + src[i1]! * (p - i0);
  }
  return out;
}

/** Per-window rank normalisation to [-1, 1] (ties get their average rank), as in training. */
export function rankNormalize(x: Float32Array): Float32Array {
  const n = x.length;
  const order = Uint32Array.from({ length: n }, (_, i) => i);
  order.sort((a, b) => x[a]! - x[b]! || a - b);
  const out = new Float32Array(n);
  const denom = Math.max(n - 1, 1);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && x[order[j + 1]!] === x[order[i]!]) j++;
    const rank = (i + j) / 2;
    const v = (rank / denom) * 2 - 1;
    for (let k = i; k <= j; k++) out[order[k]!] = v;
    i = j + 1;
  }
  return out;
}

/** Fill a window by repeating a short strip (keeps beat order, unlike mirroring). */
function tileTo(src: Float32Array, len: number): Float32Array {
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) out[i] = src[i % src.length]!;
  return out;
}

/** Run the model over `x` (500 Hz) and return each head's class id per sample. */
async function labelSamples(x: Float32Array, infer: Infer): Promise<Labels> {
  const m = x.length;
  if (m <= MODEL_LEN) {
    const lab = await infer(rankNormalize(tileTo(x, MODEL_LEN)));
    return { frame: lab.frame.slice(0, m), beat: lab.beat.slice(0, m), rhythm: lab.rhythm.slice(0, m) };
  }
  const out: Labels = { frame: new Uint8Array(m), beat: new Uint8Array(m), rhythm: new Uint8Array(m) };
  const starts: number[] = [];
  for (let s = 0; s + MODEL_LEN < m; s += STEP) starts.push(s);
  starts.push(m - MODEL_LEN);
  let pos = 0;
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k]!;
    const lab = await infer(rankNormalize(x.subarray(s, s + MODEL_LEN)));
    const end = k === starts.length - 1 ? m : s + MODEL_LEN - MARGIN;
    for (let i = pos; i < end; i++) {
      out.frame[i] = lab.frame[i - s]!;
      out.beat[i] = lab.beat[i - s]!;
      out.rhythm[i] = lab.rhythm[i - s]!;
    }
    pos = Math.max(pos, end);
  }
  return out;
}

type Run = { cls: number; start: number; end: number };

function toRuns(lab: Uint8Array): Run[] {
  const runs: Run[] = [];
  for (let i = 0; i < lab.length; i++) {
    const cls = lab[i] === WAVE_PACED ? WAVE_QRS : lab[i]!;
    const last = runs[runs.length - 1];
    if (last && last.cls === cls) last.end = i + 1;
    else runs.push({ cls, start: i, end: i + 1 });
  }
  return runs;
}

/** Absorb flicker runs into their predecessor, then merge equal neighbours. */
function dropShortRuns(runs: Run[]): Run[] {
  const kept: Run[] = [];
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i]!;
    const short = r.end - r.start < MIN_RUN;
    const prev = kept[kept.length - 1];
    if (short && prev) {
      prev.end = r.end;
    } else if (short && runs[i + 1]) {
      runs[i + 1]!.start = r.start;
    } else if (prev && prev.cls === r.cls) {
      prev.end = r.end;
    } else {
      kept.push({ ...r });
    }
  }
  return kept;
}

/** Share of `[start, end)` where `lab` equals `cls`. */
function share(lab: Uint8Array, start: number, end: number, cls: number): number {
  let hit = 0;
  for (let i = start; i < end; i++) if (lab[i] === cls) hit++;
  return end > start ? hit / (end - start) : 0;
}

/**
 * Drop "P" waves the model draws inside ventricular activity. A wide ventricular complex has
 * no atrial wave of its own, so a P next to one is its own upstroke or T wave misread (the same
 * reasoning as OpenECG's `suppress_p_around_wide_qrs`, but driven by the model's beat and
 * rhythm heads so a sinus beat with bundle-branch block keeps its real P). A P is removed:
 *   - anywhere the rhythm head says ventricular for at least a second,
 *   - anywhere from 300 ms before the first to 300 ms after the last of a run of back-to-back
 *     ventricular beats (VT), which also covers a lone PVC and its immediate surroundings.
 */
function suppressVentricularP(runs: Run[], lab: Labels): Run[] {
  const spans: [number, number][] = [];

  let i = 0;
  const n = lab.rhythm.length;
  while (i < n) {
    if (lab.rhythm[i] !== RHYTHM_VENTRICULAR) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && lab.rhythm[j] === RHYTHM_VENTRICULAR) j++;
    if (j - i >= MIN_VENT_RHYTHM) spans.push([i, j]);
    i = j;
  }

  const qrs = runs.filter((r) => r.cls === WAVE_QRS);
  const vpc = qrs.map((r) => share(lab.beat, r.start, r.end, BEAT_VENTRICULAR) > 0.5);
  for (let a = 0; a < qrs.length; ) {
    if (!vpc[a]) {
      a++;
      continue;
    }
    let b = a;
    while (b + 1 < qrs.length && vpc[b + 1] && qrs[b + 1]!.start - qrs[b]!.end <= MAX_VT_RR) b++;
    spans.push([qrs[a]!.start - GUARD, qrs[b]!.end + GUARD]);
    a = b + 1;
  }
  if (!spans.length) return runs;

  const out: Run[] = [];
  for (const r of runs) {
    const dead = r.cls === WAVE_P && spans.some(([s, e]) => r.start < e && r.end > s);
    const cls = dead ? 0 : r.cls;
    const last = out[out.length - 1];
    if (last && last.cls === cls) last.end = r.end;
    else out.push({ cls, start: r.start, end: r.end });
  }
  return out;
}

/** Name the gaps between waves: PR before a QRS that follows a P, ST between QRS and T, else TP. */
function runsToMarks(runs: Run[], len: number): Uint8Array {
  const marks = new Uint8Array(len).fill(M_TP);
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i]!;
    const prev = runs[i - 1]?.cls;
    const next = runs[i + 1]?.cls;
    let mark: number;
    if (r.cls === WAVE_P) mark = M_P;
    else if (r.cls === WAVE_QRS) mark = M_QRS;
    else if (r.cls === WAVE_T) mark = M_T;
    else if (prev === WAVE_P && next === WAVE_QRS) mark = M_PR;
    else if (prev === WAVE_QRS && (next === WAVE_T || next === undefined)) mark = M_ST;
    else if (prev === undefined && next === WAVE_T) mark = M_ST;
    else mark = M_TP;
    marks.fill(mark, r.start, r.end);
  }
  return marks;
}

/**
 * Cycle marks (indices into CYCLE_MARKS) for one strip, same length as `signal`.
 * `rateHz` is the strip's effective sample rate (samples per second of paper).
 */
export async function segmentSignal(
  signal: Float32Array,
  rateHz: number,
  infer: Infer,
): Promise<Uint8Array> {
  const n = signal.length;
  if (n < 8 || !(rateHz > 1)) return new Uint8Array(n).fill(M_TP);
  const m = Math.max(16, Math.round((n / rateHz) * MODEL_FS));
  const x = resample(signal, m);
  const labels = await labelSamples(x, infer);
  const runs = suppressVentricularP(dropShortRuns(toRuns(labels.frame)), labels);
  const marks = runsToMarks(runs, m);
  if (m === n) return marks;
  const out = new Uint8Array(n);
  const scale = n > 1 ? (m - 1) / (n - 1) : 0;
  for (let i = 0; i < n; i++) out[i] = marks[Math.min(m - 1, Math.round(i * scale))]!;
  return out;
}