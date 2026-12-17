/**
 * Drives the 3D simulation from an uploaded trace. A grid view is a dozen short loops, which
 * the heart cannot be matched against by eye, so the simulation follows the long lead II strip
 * instead: it plays the standard sinus cycle, time-warped beat by beat so that each labelled
 * stretch of the strip (P, PR, QRS, ST, T, TP) lines up with the same stretch of the cycle.
 * The heart is then always at the same point as the strip's playhead, whatever the rhythm does.
 */
import type { UploadedEkg } from "./ekgUpload";
import { CYCLE_MARKS, sampleWave, type WaveSample } from "./ekgWaveforms";
import { NSR_PAPER_SEC } from "./pathwayTiming";

/** The cycle length the warped simulation runs on (the sinus cycle's own). */
export const UPLOAD_SIM_CYCLE_SEC = NSR_PAPER_SEC;

type Range = { lo: number; len: number };

/** Where each cycle mark sits in one sinus cycle: start and length, as fractions of the cycle. */
function sinusRanges(): (Range | null)[] {
  const N = 2000;
  const marks = Array.from({ length: N }, (_, i) =>
    CYCLE_MARKS.findIndex((m) => m.id === sampleWave("nsr", i / N).mark),
  );
  const best: (Range | null)[] = CYCLE_MARKS.map(() => null);
  // Runs are read circularly so TP, which wraps round the end of the cycle, stays in one piece.
  const first = marks.findIndex((m, i) => m !== marks[(i + N - 1) % N]);
  if (first < 0) return best;
  let i = 0;
  while (i < N) {
    const s = (first + i) % N;
    const m = marks[s]!;
    let len = 1;
    while (i + len < N && marks[(s + len) % N] === m) len++;
    if (m >= 0 && (!best[m] || len / N > best[m]!.len)) best[m] = { lo: s / N, len: len / N };
    i += len;
  }
  return best;
}

let ranges: (Range | null)[] | null = null;

type Run = { start: number; end: number; mark: number };
const runCache = new WeakMap<Uint8Array, Run[]>();

function runsOf(marks: Uint8Array): Run[] {
  let runs = runCache.get(marks);
  if (runs) return runs;
  runs = [];
  for (let i = 0; i < marks.length; i++) {
    const last = runs[runs.length - 1];
    if (last && last.mark === marks[i]) last.end = i + 1;
    else runs.push({ start: i, end: i + 1, mark: marks[i]! });
  }
  runCache.set(marks, runs);
  return runs;
}

/** The labelled strip that drives the simulation: the long rhythm strip when there is one. */
function drivingStrip(upload: UploadedEkg): { marks: Uint8Array; durationSec: number } | null {
  if (upload.rhythmSignal && upload.rhythmDurationSec && upload.rhythmMarks) {
    return { marks: upload.rhythmMarks, durationSec: upload.rhythmDurationSec };
  }
  if (upload.marks) return { marks: upload.marks, durationSec: upload.durationSec };
  return null;
}

/** True once the upload has labels to drive the simulation with. */
export function uploadSimReady(upload: UploadedEkg | null): boolean {
  return !!upload && drivingStrip(upload) !== null;
}

/**
 * The simulation's sample for an upload at `elapsedSec`: the sinus cycle at the point that
 * matches where the strip is now. Null until the upload has been segmented.
 */
export function sampleUploadSim(
  upload: UploadedEkg,
  elapsedSec: number,
): { sample: WaveSample; tCycle: number } | null {
  const strip = drivingStrip(upload);
  if (!strip || strip.marks.length < 2) return null;
  ranges ??= sinusRanges();

  // Same loop the drawn strip uses, so the heart and the strip's playhead agree.
  const dur = Math.max(0.5, strip.durationSec);
  const phase = (((elapsedSec % dur) + dur) % dur) / dur;
  const idx = phase * (strip.marks.length - 1);

  const runs = runsOf(strip.marks);
  let lo = 0;
  let hi = runs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (runs[mid]!.start <= idx) lo = mid;
    else hi = mid - 1;
  }
  const run = runs[lo]!;
  const range = ranges[run.mark];
  if (!range) return null;

  const frac = Math.min(1, Math.max(0, (idx - run.start) / Math.max(1, run.end - run.start)));
  const tCycle = (((range.lo + frac * range.len) % 1) + 1) % 1;
  const base = sampleWave("nsr", tCycle);
  return {
    tCycle,
    sample: {
      ...base,
      mark: CYCLE_MARKS[run.mark]!.id,
      phase: `Uploaded EKG · ${base.phase}`,
    },
  };
}
