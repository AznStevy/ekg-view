import type { FindingId } from "./findings";
import { getFinding } from "./findings";
import {
  CYCLE_MARKS,
  LEAD_GRID,
  LEADS,
  sampleWave,
  type CycleMark,
  type LeadId,
  type WaveSample,
} from "./ekgWaveforms";
import {
  sampleUploaded,
  sampleUploadedLeadMark,
  sampleUploadedRhythm,
  sampleUploadedRhythmMark,
  type UploadedEkg,
} from "./ekgUpload";
import { sampleUploadSim, UPLOAD_SIM_CYCLE_SEC, uploadSimReady } from "./uploadSim";

const GRID = {
  /** 1 mm small boxes */
  small: "rgba(61, 184, 200, 0.11)",
  /** 5 mm large boxes */
  large: "rgba(61, 184, 200, 0.38)",
  baseline: "rgba(138, 160, 174, 0.28)",
  wave: "#3db8c8",
  label: "#8aa0ae",
  panelLine: "rgba(94, 160, 180, 0.22)",
  /** Upload loop seam — where the recording begins / restarts */
  cycleRestart: "rgba(220, 232, 240, 0.28)",
};

const MARK_COLORS: Record<CycleMark, { idle: string; active: string; text: string }> = {
  P: { idle: "rgba(240, 192, 64, 0.12)", active: "rgba(240, 192, 64, 0.55)", text: "#f0c040" },
  PR: { idle: "rgba(255, 122, 74, 0.1)", active: "rgba(255, 122, 74, 0.5)", text: "#ff9a6a" },
  QRS: { idle: "rgba(61, 184, 200, 0.12)", active: "rgba(61, 184, 200, 0.6)", text: "#3db8c8" },
  ST: { idle: "rgba(110, 200, 150, 0.1)", active: "rgba(110, 200, 150, 0.5)", text: "#6ec896" },
  T: { idle: "rgba(126, 160, 255, 0.1)", active: "rgba(126, 160, 255, 0.5)", text: "#8eb0ff" },
  TP: { idle: "rgba(138, 160, 174, 0.08)", active: "rgba(138, 160, 174, 0.35)", text: "#8aa0ae" },
};

export type CustomSampleOpts = {
  /**
   * When true, `fn` receives absolute elapsed seconds and the rolling window is
   * sampled without cycle-wrapping (so one-shot arcs like cardioversion stay continuous).
   */
  absolute?: boolean;
  /** Conduction / phase-bar progress when using absolute sampling. */
  tCycleAt?: (elapsedSec: number) => number;
  /** Keep the current strip pixels; next update will rewrite from the sampler. */
  preserveTrace?: boolean;
};

export type CalipersState = {
  enabled: boolean;
  /** Window fraction 0…1 (left = older) */
  x0: number | null;
  x1: number | null;
  march: boolean;
};

export type CalipersReadout = {
  intervalSec: number;
  intervalMs: number;
  bpm: number;
};

/** Classic 3×4 paper grid (+ rhythm) vs stacked 12-row monitor. */
export type EkgDisplayMode = "grid" | "channels";

export type EkgTrace = {
  canvas: HTMLCanvasElement;
  setFinding: (id: FindingId, opts?: { preserveTrace?: boolean }) => void;
  setCycleSec: (sec: number) => void;
  /** Shift the looping beat phase (seconds); reset when the finding or upload changes. */
  setPhaseOffsetSec: (sec: number) => void;
  getCycleSec: () => number;
  /** Colour the trace by where each stretch sits in the cycle (P, QRS, T, …). */
  setSegmentHighlight: (on: boolean) => void;
  /** False for an upload that has not been segmented yet. */
  segmentHighlightAvailable: () => boolean;
  /** True when the heart is following the upload's labelled strip rather than a built-in rhythm. */
  uploadSimActive: () => boolean;
  /** Repaint the visible window after the upload's marks changed (segmentation finished). */
  refreshSegments: () => void;
  setUpload: (upload: UploadedEkg | null) => void;
  setCustomSample: (fn: ((t: number) => WaveSample) | null, opts?: CustomSampleOpts) => void;
  /** Wire scrubbing; return false to ignore */
  onScrub: (handler: (deltaSec: number) => void) => void;
  setCalipersEnabled: (on: boolean) => void;
  setCalipersMarch: (on: boolean) => void;
  clearCalipers: () => void;
  getCalipers: () => CalipersState;
  getCalipersReadout: () => CalipersReadout | null;
  onCalipersChange: (handler: (readout: CalipersReadout | null) => void) => void;
  setDisplayMode: (mode: EkgDisplayMode) => void;
  getDisplayMode: () => EkgDisplayMode;
  update: (elapsedSec: number) => Pick<WaveSample, "phase" | "active" | "mark" | "leads"> & { tCycle: number };
  resize: () => void;
  getWindowSec: () => number;
};

export function createEkgTrace(host: HTMLElement): EkgTrace {
  const canvas = document.createElement("canvas");
  canvas.className = "ekg-canvas";
  canvas.style.cursor = "ew-resize";
  canvas.title = "Drag or swipe to scrub the EKG";
  host.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2d context unavailable");

  let findingId: FindingId = "nsr";
  let cycleSec = getFinding("nsr").cycleSec;
  let upload: UploadedEkg | null = null;
  let customSample: ((t: number) => WaveSample) | null = null;
  let customAbsolute = false;
  let customTCycleAt: ((elapsedSec: number) => number) | null = null;
  /** Shifts the looping beat phase so a rhythm can continue from where another sampler left it. */
  let phaseOffsetSec = 0;
  let scrubHandler: ((deltaSec: number) => void) | null = null;
  let calipersHandler: ((readout: CalipersReadout | null) => void) | null = null;
  let calipers: CalipersState = { enabled: false, x0: null, x1: null, march: false };
  let caliperDragging = false;
  let caliperDragWhich: "x0" | "x1" | "new" | null = null;
  let caliperMoved = false;
  let caliperCommittedNew = false;
  let caliperDown = { x: 0, y: 0, frac: 0 };
  let displayMode: EkgDisplayMode = "grid";
  let dpr = 1;
  let cssW = 0;
  let cssH = 0;
  /** Top of waveform area (below cycle bar) — calipers span from here down */
  let caliperTop = 0;
  /**
   * Time span currently represented across the rhythm / full-width strip.
   * Grid lead cells show only the most recent COLUMN_WINDOW_SEC of this buffer
   * so paper speed matches the bottom Lead II strip.
   */
  let viewWindowSec = 2.0;
  /** Pixels per 1 mm (small box). Large box = 5 mm = 0.2 s at standard speed. */
  let paperMmPx = 4;

  /** Standard ECG: 25 mm/s → one large box (5 mm) = 0.2 s */
  const LARGE_BOX_SEC = 0.2;
  const SMALL_PER_LARGE = 5;
  /**
   * Seconds shown in one 12-lead grid column.
   * Slightly shorter than classic 2.5 s so paper boxes read larger on screen
   * while speed (25 mm/s) and gain (10 mm/mV) stay calibrated.
   */
  const COLUMN_WINDOW_SEC = 2.0;
  /** Full12 rhythm strip = 4 columns wide → 4× the column window */
  const GRID_COLS = 4;
  const MAX_WINDOW_SEC = COLUMN_WINDOW_SEC * GRID_COLS;
  /** Shared playhead inset from each cell's right edge (keeps col-4 ‖ rhythm aligned). */
  const PLAYHEAD_INSET_PX = 8;
  /**
   * Samples across the longest (rhythm) window.
   * With incremental fill we only sample new bins each frame; SUBSAMPLE stays
   * for peak-hold so thin QRS don't alias.
   */
  const SAMPLES = 180 * GRID_COLS;
  const SUBSAMPLE = 4;
  const buffers: Record<LeadId, Float32Array> = Object.fromEntries(
    LEADS.map((l) => [l, new Float32Array(SAMPLES)]),
  ) as Record<LeadId, Float32Array>;
  /** Full uploaded rhythm strip (may be longer than grid II) */
  const rhythmBuffer = new Float32Array(SAMPLES);
  /** Cycle mark (index into CYCLE_MARKS) for every column, grid time base / rhythm strip. */
  const TP_MARK = CYCLE_MARKS.findIndex((m) => m.id === "TP");
  const markBuf = new Uint8Array(SAMPLES).fill(TP_MARK);
  /** Per-lead marks, used when an upload's columns are different slices of time. */
  const leadMarkBufs = Object.fromEntries(
    LEADS.map((l) => [l, new Uint8Array(SAMPLES).fill(TP_MARK)]),
  ) as Record<LeadId, Uint8Array>;
  const rhythmMarkBuf = new Uint8Array(SAMPLES).fill(TP_MARK);
  /** When columns overlap in one bin, the more specific mark wins. */
  const MARK_RANK: Record<string, number> = { QRS: 0, P: 1, T: 2, ST: 3, PR: 4, TP: 5 };
  let segmentHighlight = false;
  /** Absolute time at the right edge of the buffers (newest sample). */
  let bufferEndSec = Number.NaN;
  let bufferWindowSec = 0;
  let buffersDirty = true;
  /** Cycle length used when painting restart marks (upload grid loop). */
  let paintCycleSec = 1;
  /** Longer cycle for the bottom rhythm strip when present */
  let paintRhythmCycleSec = 1;
  /** This frame's strip-driven simulation sample for an upload (null for built-in rhythms). */
  let simOut: ReturnType<typeof sampleUploadSim> = null;

  function invalidateBuffers() {
    buffersDirty = true;
    bufferEndSec = Number.NaN;
    for (const l of LEADS) buffers[l].fill(0);
    rhythmBuffer.fill(0);
    markBuf.fill(TP_MARK);
    for (const l of LEADS) leadMarkBufs[l].fill(TP_MARK);
    rhythmMarkBuf.fill(TP_MARK);
  }

  function segmentHighlightAvailable(): boolean {
    return !upload || !!upload.marks;
  }

  function setSegmentHighlight(on: boolean) {
    segmentHighlight = on;
  }

  function sampleAt(tNorm: number, tAbs?: number): WaveSample {
    if (upload) return sampleUploaded(upload, tNorm);
    if (customSample) {
      if (customAbsolute) return customSample(tAbs ?? tNorm * cycleSec);
      return customSample(tNorm);
    }
    return sampleWave(findingId, tNorm);
  }

  function effectiveCycle(): number {
    if (upload) return Math.max(0.5, upload.durationSec);
    return Math.max(0.25, cycleSec);
  }

  function resize() {
    const rect = host.getBoundingClientRect();
    cssW = Math.max(1, rect.width);
    cssH = Math.max(1, rect.height);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(cssW * dpr);
    canvas.height = Math.floor(cssH * dpr);
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function setFinding(id: FindingId, opts?: { preserveTrace?: boolean }) {
    const changed = findingId !== id;
    findingId = id;
    if (!upload) cycleSec = getFinding(id).cycleSec;
    if (changed) phaseOffsetSec = 0;
    if (changed && !opts?.preserveTrace) invalidateBuffers();
  }

  function setCycleSec(sec: number) {
    cycleSec = Math.max(0.25, sec);
  }

  /** The heart follows the strip's labels, on the sinus cycle's own timing, once an upload is labelled. */
  function uploadSimActive(): boolean {
    return !customAbsolute && uploadSimReady(upload);
  }

  function getCycleSec() {
    return uploadSimActive() ? UPLOAD_SIM_CYCLE_SEC : cycleSec;
  }

  function setUpload(next: UploadedEkg | null) {
    if (next === upload) return;
    upload = next;
    phaseOffsetSec = 0;
    invalidateBuffers();
  }

  function setPhaseOffsetSec(sec: number) {
    phaseOffsetSec = sec;
  }

  function setCustomSample(fn: ((t: number) => WaveSample) | null, opts?: CustomSampleOpts) {
    customSample = fn;
    customAbsolute = !!fn && !!opts?.absolute;
    customTCycleAt = fn && opts?.absolute ? (opts.tCycleAt ?? null) : null;
    if (!opts?.preserveTrace) {
      phaseOffsetSec = 0;
      invalidateBuffers();
    }
  }

  function onScrub(handler: (deltaSec: number) => void) {
    scrubHandler = handler;
  }

  function onCalipersChange(handler: (readout: CalipersReadout | null) => void) {
    calipersHandler = handler;
  }

  function getCalipers(): CalipersState {
    return { ...calipers };
  }

  function getCalipersReadout(): CalipersReadout | null {
    if (calipers.x0 == null || calipers.x1 == null) return null;
    // Measure in paper mm so 1 large box (5 small) = LARGE_BOX_SEC
    const dxPx = Math.abs(calipers.x1 - calipers.x0) * cssW;
    const largeBoxes = dxPx / Math.max(1e-6, paperMmPx * SMALL_PER_LARGE);
    const intervalSec = largeBoxes * LARGE_BOX_SEC;
    if (intervalSec < 0.01) return null;
    return {
      intervalSec,
      intervalMs: Math.round(intervalSec * 1000),
      bpm: Math.round(60 / intervalSec),
    };
  }

  function notifyCalipers() {
    calipersHandler?.(getCalipersReadout());
  }

  function setCalipersEnabled(on: boolean) {
    calipers.enabled = on;
    if (!on) {
      calipers.x0 = null;
      calipers.x1 = null;
      caliperDragging = false;
      caliperDragWhich = null;
      caliperMoved = false;
      caliperCommittedNew = false;
    }
    canvas.style.cursor = on ? "crosshair" : "ew-resize";
    canvas.title = on
      ? "Click two points or drag to set calipers · wheel still scrubs"
      : "Drag or swipe to scrub the EKG";
    notifyCalipers();
  }

  function setCalipersMarch(on: boolean) {
    calipers.march = on;
  }

  function clearCalipers() {
    calipers.x0 = null;
    calipers.x1 = null;
    caliperDragging = false;
    caliperDragWhich = null;
    caliperMoved = false;
    caliperCommittedNew = false;
    notifyCalipers();
  }

  function setDisplayMode(mode: EkgDisplayMode) {
    if (displayMode === mode) return;
    displayMode = mode;
    invalidateBuffers();
  }

  function getDisplayMode(): EkgDisplayMode {
    return displayMode;
  }

  function clientXToFrac(clientX: number): number {
    const rect = canvas.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  }

  function nearestCaliperHandle(frac: number): "x0" | "x1" | null {
    const hit = 0.02;
    let best: "x0" | "x1" | null = null;
    let bestD = hit;
    if (calipers.x0 != null) {
      const d = Math.abs(frac - calipers.x0);
      if (d < bestD) {
        bestD = d;
        best = "x0";
      }
    }
    if (calipers.x1 != null) {
      const d = Math.abs(frac - calipers.x1);
      if (d < bestD) {
        bestD = d;
        best = "x1";
      }
    }
    return best;
  }

  // Scrub / caliper interactions
  let dragging = false;
  let lastX = 0;
  let activePointerId: number | null = null;

  canvas.style.touchAction = "none";

  canvas.addEventListener(
    "pointerdown",
    (e) => {
      if (!e.isPrimary) return;
      e.preventDefault();
      activePointerId = e.pointerId;
      lastX = e.clientX;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* older WebViews */
      }

      if (calipers.enabled) {
        const frac = clientXToFrac(e.clientX);
        const handle = nearestCaliperHandle(frac);
        caliperDragging = true;
        caliperMoved = false;
        caliperCommittedNew = false;
        caliperDown = { x: e.clientX, y: e.clientY, frac };
        if (handle) {
          caliperDragWhich = handle;
        } else {
          caliperDragWhich = "new";
        }
        return;
      }

      dragging = true;
    },
    { passive: false },
  );
  canvas.addEventListener(
    "pointermove",
    (e) => {
      if (activePointerId !== null && e.pointerId !== activePointerId) return;

      if (calipers.enabled && caliperDragging) {
        e.preventDefault();
        const frac = clientXToFrac(e.clientX);
        const dx = e.clientX - caliperDown.x;
        const dy = e.clientY - caliperDown.y;
        if (dx * dx + dy * dy > 25) caliperMoved = true;

        if (caliperDragWhich === "x0") {
          calipers.x0 = frac;
          notifyCalipers();
        } else if (caliperDragWhich === "x1") {
          calipers.x1 = frac;
          notifyCalipers();
        } else if (caliperDragWhich === "new" && caliperMoved) {
          // Drag sets a full interval; if awaiting a second click, only move x1.
          if (calipers.x0 != null && calipers.x1 == null) {
            calipers.x1 = frac;
            caliperCommittedNew = true;
          } else if (!caliperCommittedNew) {
            calipers.x0 = caliperDown.frac;
            calipers.x1 = frac;
            caliperCommittedNew = true;
          } else {
            calipers.x1 = frac;
          }
          notifyCalipers();
        }
        return;
      }

      if (!dragging || !scrubHandler) return;
      e.preventDefault();
      const dx = e.clientX - lastX;
      lastX = e.clientX;
      const gain = e.pointerType === "touch" ? 2.1 : 1;
      const pxPerSec = (paperMmPx * SMALL_PER_LARGE) / LARGE_BOX_SEC;
      const deltaSec = (-dx / Math.max(1, pxPerSec)) * gain;
      if (dx !== 0) scrubHandler(deltaSec);
    },
    { passive: false },
  );
  const endDrag = (e: PointerEvent) => {
    if (activePointerId !== null && e.pointerId !== activePointerId) return;

    if (calipers.enabled && caliperDragging && caliperDragWhich === "new" && !caliperMoved) {
      // Click-to-place: first click sets x0; second sets x1; a third starts over.
      if (calipers.x0 == null || calipers.x1 != null) {
        calipers.x0 = caliperDown.frac;
        calipers.x1 = null;
      } else {
        calipers.x1 = caliperDown.frac;
      }
      notifyCalipers();
    }

    dragging = false;
    caliperDragging = false;
    caliperDragWhich = null;
    caliperMoved = false;
    caliperCommittedNew = false;
    activePointerId = null;
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("lostpointercapture", () => {
    dragging = false;
    caliperDragging = false;
    caliperDragWhich = null;
    caliperMoved = false;
    caliperCommittedNew = false;
    activePointerId = null;
  });
  canvas.addEventListener(
    "wheel",
    (e) => {
      if (!scrubHandler) return;
      e.preventDefault();
      const pxPerSec = (paperMmPx * SMALL_PER_LARGE) / LARGE_BOX_SEC;
      const deltaSec = (e.deltaY / 400) * (cssW / Math.max(1, pxPerSec));
      scrubHandler(deltaSec);
    },
    { passive: false },
  );

  function drawCalipers(top: number) {
    if (!calipers.enabled) return;
    const c = ctx!;
    const bottom = cssH;
    const xs: { x: number; primary: boolean }[] = [];

    if (calipers.x0 != null) xs.push({ x: calipers.x0, primary: true });
    if (calipers.x1 != null) xs.push({ x: calipers.x1, primary: true });

    if (calipers.march && calipers.x0 != null && calipers.x1 != null) {
      const step = Math.abs(calipers.x1 - calipers.x0);
      if (step > 0.008) {
        const a = Math.min(calipers.x0, calipers.x1);
        for (let k = -24; k <= 48; k++) {
          const xx = a + k * step;
          if (xx < -0.02 || xx > 1.02) continue;
          if (Math.abs(xx - calipers.x0) < 1e-4 || Math.abs(xx - calipers.x1) < 1e-4) continue;
          xs.push({ x: xx, primary: false });
        }
      }
    }

    for (const { x: frac, primary } of xs) {
      const px = frac * cssW;
      c.strokeStyle = primary ? "rgba(240, 192, 64, 0.9)" : "rgba(240, 192, 64, 0.35)";
      c.lineWidth = primary ? 1.5 : 1;
      c.setLineDash(primary ? [] : [3, 4]);
      c.beginPath();
      c.moveTo(px + 0.5, top);
      c.lineTo(px + 0.5, bottom);
      c.stroke();
      c.setLineDash([]);
      if (primary) {
        c.fillStyle = "rgba(240, 192, 64, 0.95)";
        c.beginPath();
        c.moveTo(px, top);
        c.lineTo(px - 4, top + 7);
        c.lineTo(px + 4, top + 7);
        c.closePath();
        c.fill();
      }
    }

    const readout = getCalipersReadout();
    if (readout && calipers.x0 != null && calipers.x1 != null) {
      const mid = ((calipers.x0 + calipers.x1) / 2) * cssW;
      const label = `${readout.intervalMs} ms · ${readout.bpm} /min`;
      c.font = '600 11px "IBM Plex Mono", monospace';
      const tw = c.measureText(label).width;
      const lx = Math.max(6, Math.min(cssW - tw - 10, mid - tw / 2));
      const ly = top + 10;
      c.fillStyle = "rgba(8, 14, 18, 0.78)";
      roundRect(c, lx - 4, ly - 2, tw + 8, 16, 4);
      c.fill();
      c.fillStyle = "#f0c040";
      c.textAlign = "left";
      c.textBaseline = "top";
      c.fillText(label, lx, ly);
    }
  }

  function finishFrame(
    sample: WaveSample,
    tCycle: number,
  ): Pick<WaveSample, "phase" | "active" | "mark" | "leads"> & { tCycle: number } {
    drawCalipers(caliperTop);
    if (simOut) {
      const s = simOut.sample;
      return { phase: s.phase, active: s.active, mark: s.mark, tCycle: simOut.tCycle, leads: s.leads };
    }
    return { phase: sample.phase, active: sample.active, mark: sample.mark, tCycle, leads: sample.leads };
  }

  function drawCycleBar(y: number, h: number, active: CycleMark) {
    const c = ctx!;
    const pad = 4;
    const n = CYCLE_MARKS.length;
    const gap = 3;
    const cellW = (cssW - pad * 2 - gap * (n - 1)) / n;

    c.fillStyle = "rgba(8, 14, 18, 0.55)";
    c.fillRect(0, y, cssW, h);

    CYCLE_MARKS.forEach((m, i) => {
      const x = pad + i * (cellW + gap);
      const on = m.id === active;
      const colors = MARK_COLORS[m.id];
      c.fillStyle = on ? colors.active : colors.idle;
      roundRect(c, x, y + 4, cellW, h - 8, 5);
      c.fill();

      if (on) {
        c.strokeStyle = colors.text;
        c.lineWidth = 1.5;
        c.stroke();
        c.shadowColor = colors.text;
        c.shadowBlur = 10;
        c.stroke();
        c.shadowBlur = 0;
      }

      c.fillStyle = on ? "#0a1218" : colors.text;
      c.font = `600 ${Math.max(10, Math.min(13, h * 0.38))}px "IBM Plex Mono", monospace`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(m.label, x + cellW / 2, y + h / 2 + 0.5);
    });
  }

  function roundRect(
    c: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ) {
    const rr = Math.min(r, w / 2, h / 2);
    c.beginPath();
    c.moveTo(x + rr, y);
    c.arcTo(x + w, y, x + w, y + h, rr);
    c.arcTo(x + w, y + h, x, y + h, rr);
    c.arcTo(x, y + h, x, y, rr);
    c.arcTo(x, y, x + w, y, rr);
    c.closePath();
  }

  function drawLeadCell(
    lead: LeadId,
    x: number,
    y: number,
    w: number,
    h: number,
    cursorXLocal: number,
    opts?: {
      missing?: boolean;
      label?: string;
      fromFrac?: number;
      toFrac?: number;
      /** Use full uploaded rhythm strip buffer instead of grid II */
      useRhythmBuffer?: boolean;
      /** Override loop period for restart marks (defaults to paintCycleSec) */
      restartCycleSec?: number;
      /**
       * What to paint. 12-channel uses chrome → wave → overlay so tall QRS can
       * spill into neighboring rows without later grids covering the tips.
       */
      paint?: "all" | "chrome" | "wave" | "overlay";
      /**
       * When false, the waveform may leave the cell vertically (still clipped
       * to the strip width). Classic paper grid keeps the default clip.
       */
      clipWave?: boolean;
    },
  ) {
    const c = ctx!;
    const buf = opts?.useRhythmBuffer ? rhythmBuffer : buffers[lead];
    const missing = !!opts?.missing;
    const label = opts?.label ?? lead;
    const fromFrac = Math.max(0, Math.min(1, opts?.fromFrac ?? 0));
    const toFrac = Math.max(fromFrac + 1e-6, Math.min(1, opts?.toFrac ?? 1));
    const i0 = Math.round(fromFrac * (SAMPLES - 1));
    const i1 = Math.round(toFrac * (SAMPLES - 1));
    const span = Math.max(1, i1 - i0);
    const restartCycle = opts?.restartCycleSec ?? paintCycleSec;
    const paint = opts?.paint ?? "all";
    const doChrome = paint === "all" || paint === "chrome";
    const doWave = paint === "all" || paint === "wave";
    const doOverlay = paint === "all" || paint === "overlay";
    const clipWave = opts?.clipWave !== false;
    // Live edge = right of this cell. Same inset on every cell → column 4 lines up
    // with the rhythm strip (both end at cssW - pad).
    void cursorXLocal;
    const cursorLocal = Math.max(PLAYHEAD_INSET_PX, w - PLAYHEAD_INSET_PX);
    const playX = x + cursorLocal;

    // Square paper boxes: 1 mm small, 5 mm large (= 0.2 s horizontally)
    const mm = paperMmPx;
    const mid = y + h * 0.55;
    // Fixed paper gain: 10 mm/mV — same in grid and 12-channel (do not scale by row height).
    const MM_PER_MV = 10;
    const amp = paperMmPx * MM_PER_MV;

    if (doChrome) {
      c.save();
      c.beginPath();
      c.rect(x, y, w, h);
      c.clip();

      if (missing) {
        c.fillStyle = "rgba(8, 14, 18, 0.55)";
        c.fillRect(x, y, w, h);
      }

      const drawGrid = (major: boolean) => {
        c.strokeStyle = major ? GRID.large : GRID.small;
        c.lineWidth = major ? 1.25 : 1;
        // Vertical
        for (let i = 0; ; i++) {
          const gx = x + i * mm;
          if (gx > x + w + 0.5) break;
          if ((i % 5 === 0) !== major) continue;
          c.beginPath();
          c.moveTo(Math.floor(gx) + 0.5, y);
          c.lineTo(Math.floor(gx) + 0.5, y + h);
          c.stroke();
        }
        // Horizontal
        for (let i = 0; ; i++) {
          const gy = y + i * mm;
          if (gy > y + h + 0.5) break;
          if ((i % 5 === 0) !== major) continue;
          c.beginPath();
          c.moveTo(x, Math.floor(gy) + 0.5);
          c.lineTo(x + w, Math.floor(gy) + 0.5);
          c.stroke();
        }
      };
      drawGrid(false);
      drawGrid(true);

      c.strokeStyle = GRID.baseline;
      c.beginPath();
      c.moveTo(x, mid);
      c.lineTo(x + w, mid);
      c.stroke();

      // Faint vertical marks where the uploaded recording loops (all leads)
      if (upload && Number.isFinite(bufferEndSec) && restartCycle > 0.25) {
        c.strokeStyle = GRID.cycleRestart;
        c.lineWidth = 1;
        c.setLineDash([3, 4]);
        let prevPhase = Number.NaN;
        for (let i = i0; i <= i1; i++) {
          const age = ((SAMPLES - 1 - i) / Math.max(1, SAMPLES - 1)) * viewWindowSec;
          const tAbs = bufferEndSec - age;
          const phase = ((tAbs % restartCycle) + restartCycle) % restartCycle;
          if (Number.isFinite(prevPhase) && prevPhase > phase + restartCycle * 0.5) {
            const px = x + ((i - i0) / span) * w;
            c.beginPath();
            c.moveTo(Math.floor(px) + 0.5, y);
            c.lineTo(Math.floor(px) + 0.5, y + h);
            c.stroke();
          }
          prevPhase = phase;
        }
        c.setLineDash([]);
      }

      if (!missing) {
        c.fillStyle = "rgba(240, 192, 64, 0.06)";
        c.fillRect(playX - 3, y, 6, h);
      }

      c.restore();
    }

    if (doWave && !missing) {
      c.save();
      c.beginPath();
      if (clipWave) {
        c.rect(x, y, w, h);
      } else {
        // Keep the strip width; allow tall deflections into neighboring rows.
        c.rect(x, 0, w, cssH);
      }
      c.clip();

      const cx = playX;

      c.beginPath();
      for (let i = i0; i <= i1; i++) {
        const px = x + ((i - i0) / span) * w;
        const py = mid - buf[i]! * amp;
        if (i === i0) c.moveTo(px, py);
        else c.lineTo(px, py);
      }
      c.strokeStyle = GRID.wave;
      c.lineWidth = 1.5;
      c.lineJoin = "round";
      c.lineCap = "round";
      c.stroke();

      if (segmentHighlight && segmentHighlightAvailable()) {
        // Recolour each run of one cycle mark over the base trace. TP is drawn too: the base
        // stroke is the same teal as QRS, so leaving it would read as QRS.
        const marks = opts?.useRhythmBuffer
          ? rhythmMarkBuf
          : upload?.leadMarks?.[lead]
            ? leadMarkBufs[lead]
            : markBuf;
        c.lineWidth = 2.4;
        let runStart = i0;
        for (let i = i0 + 1; i <= i1 + 1; i++) {
          if (i <= i1 && marks[i] === marks[runStart]) continue;
          const mark = CYCLE_MARKS[marks[runStart]!]!.id;
          // End one sample past the run so neighbouring colours meet without a gap.
          const end = Math.min(i1, i);
          c.beginPath();
          for (let k = runStart; k <= end; k++) {
            const px = x + ((k - i0) / span) * w;
            const py = mid - buf[k]! * amp;
            if (k === runStart) c.moveTo(px, py);
            else c.lineTo(px, py);
          }
          c.strokeStyle = MARK_COLORS[mark].text;
          c.stroke();
          runStart = i;
        }
      }

      const idx = Math.min(i1, Math.max(i0, i0 + Math.round((cursorLocal / w) * span)));
      const cy = mid - buf[idx]! * amp;

      const glowFrom = Math.max(i0, idx - 14);
      const glowTo = Math.min(i1, idx + 2);
      c.beginPath();
      for (let i = glowFrom; i <= glowTo; i++) {
        const px = x + ((i - i0) / span) * w;
        const py = mid - buf[i]! * amp;
        if (i === glowFrom) c.moveTo(px, py);
        else c.lineTo(px, py);
      }
      c.strokeStyle = "rgba(230, 248, 255, 0.95)";
      c.lineWidth = 2.4;
      c.lineJoin = "round";
      c.lineCap = "round";
      c.shadowColor = "#3db8c8";
      c.shadowBlur = 8;
      c.stroke();
      c.shadowBlur = 0;

      // Cursor dot follows the wave tip (may sit in the spill zone).
      // Vertical playhead is drawn in the overlay pass so it stays cell-bounded
      // and is not covered by neighboring spilled waves.
      c.fillStyle = "rgba(240, 192, 64, 0.35)";
      c.beginPath();
      c.arc(cx, cy, 7, 0, Math.PI * 2);
      c.fill();

      c.fillStyle = "#fff6d0";
      c.shadowColor = "#f0c040";
      c.shadowBlur = 12;
      c.beginPath();
      c.arc(cx, cy, 3.6, 0, Math.PI * 2);
      c.fill();
      c.shadowBlur = 0;

      c.fillStyle = "#ffffff";
      c.beginPath();
      c.arc(cx, cy, 1.6, 0, Math.PI * 2);
      c.fill();

      c.restore();
    }

    if (doOverlay) {
      c.fillStyle = missing ? "rgba(138, 160, 174, 0.55)" : GRID.label;
      c.font = '600 11px "IBM Plex Mono", monospace';
      c.textAlign = "left";
      c.textBaseline = "top";
      c.fillText(missing ? `${label} · —` : label, x + 6, y + 5);

      c.strokeStyle = GRID.panelLine;
      c.lineWidth = 1;
      c.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

      // Playhead guide: always cell-bounded (drawn here so spilled waves cannot
      // cover it). Inset keeps the last column + rhythm strip lines visible.
      if (!missing) {
        c.strokeStyle = "rgba(240, 192, 64, 0.55)";
        c.lineWidth = 1.25;
        c.beginPath();
        c.moveTo(Math.floor(playX) + 0.5, y);
        c.lineTo(Math.floor(playX) + 0.5, y + h);
        c.stroke();
      }
    }
  }

  /** Chrome → wave → overlay so tall deflections can spill across neighboring cells. */
  function paintSpillingLeadCells(
    cells: Array<{
      lead: LeadId;
      x: number;
      y: number;
      w: number;
      h: number;
      cursorXLocal: number;
      opts?: {
        missing?: boolean;
        label?: string;
        fromFrac?: number;
        toFrac?: number;
        useRhythmBuffer?: boolean;
        restartCycleSec?: number;
        /** When false, clip the wave to the cell (rhythm strip). Default true. */
        spillWave?: boolean;
      };
    }>,
  ) {
    for (const paint of ["chrome", "wave", "overlay"] as const) {
      for (const cell of cells) {
        const spill = cell.opts?.spillWave !== false;
        drawLeadCell(cell.lead, cell.x, cell.y, cell.w, cell.h, cell.cursorXLocal, {
          ...cell.opts,
          paint,
          clipWave: !spill,
        });
      }
    }
  }

  function displayLeads(): LeadId[] {
    if (!upload) return [...LEADS];
    return upload.availableLeads.length ? [...upload.availableLeads] : [...LEADS];
  }

  function sampleNormAt(tAbs: number, cycle: number): WaveSample {
    if (customAbsolute) return sampleAt(0, tAbs);
    const tc = (((tAbs + phaseOffsetSec) % cycle) + cycle) % cycle;
    return sampleAt(tc / cycle, tAbs);
  }

  /** Peak-hold sample into buffer column `i` for absolute time near `endSec`. */
  function fillBin(i: number, endSec: number, cycle: number, shown: Set<LeadId>, dtBin: number) {
    const ageCenter = ((SAMPLES - 1 - i) / (SAMPLES - 1)) * viewWindowSec;
    for (const lead of LEADS) buffers[lead][i] = 0;
    rhythmBuffer[i] = 0;
    let binMark = TP_MARK;
    let rhythmMark = -1;
    const leadBinMark: Partial<Record<LeadId, number>> = {};
    const rhythmCycle =
      upload?.rhythmSignal && upload.rhythmDurationSec
        ? upload.rhythmDurationSec
        : cycle;
    for (let s = 0; s < SUBSAMPLE; s++) {
      const frac = (s + 0.5) / SUBSAMPLE;
      const age = ageCenter + (frac - 0.5) * dtBin;
      const tAbs = endSec - age;
      const smp = sampleNormAt(tAbs, cycle);
      const m = upload && !upload.marks ? TP_MARK : CYCLE_MARKS.findIndex((x) => x.id === smp.mark);
      if (m >= 0 && MARK_RANK[CYCLE_MARKS[m]!.id]! < MARK_RANK[CYCLE_MARKS[binMark]!.id]!) binMark = m;
      const tNorm = customAbsolute ? 0 : ((((tAbs + phaseOffsetSec) % cycle) + cycle) % cycle) / cycle;
      for (const lead of LEADS) {
        if (!shown.has(lead)) continue;
        const v = smp.leads[lead]!;
        if (Math.abs(v) >= Math.abs(buffers[lead][i]!)) buffers[lead][i] = v;
        if (upload?.leadMarks?.[lead]) {
          const lm = sampleUploadedLeadMark(upload, lead, tNorm) ?? TP_MARK;
          const cur = leadBinMark[lead];
          if (cur === undefined || MARK_RANK[CYCLE_MARKS[lm]!.id]! < MARK_RANK[CYCLE_MARKS[cur]!.id]!) {
            leadBinMark[lead] = lm;
          }
        }
      }
      if (upload?.rhythmSignal) {
        const rt = ((tAbs % rhythmCycle) + rhythmCycle) % rhythmCycle;
        const rv = sampleUploadedRhythm(upload, rt / rhythmCycle);
        if (Math.abs(rv) >= Math.abs(rhythmBuffer[i]!)) rhythmBuffer[i] = rv;
        const rm = sampleUploadedRhythmMark(upload, rt / rhythmCycle);
        const rmi = rm ? CYCLE_MARKS.findIndex((x) => x.id === rm) : TP_MARK;
        if (rhythmMark < 0 || MARK_RANK[CYCLE_MARKS[rmi]!.id]! < MARK_RANK[CYCLE_MARKS[rhythmMark]!.id]!) rhythmMark = rmi;
      } else if (shown.has("II")) {
        rhythmBuffer[i] = buffers.II[i]!;
      }
    }
    markBuf[i] = binMark;
    for (const lead of LEADS) leadMarkBufs[lead][i] = leadBinMark[lead] ?? TP_MARK;
    rhythmMarkBuf[i] = upload?.rhythmSignal ? (rhythmMark < 0 ? TP_MARK : rhythmMark) : binMark;
  }

  function rebuildBuffers(endSec: number, cycle: number, shown: Set<LeadId>) {
    const dtBin = viewWindowSec / Math.max(1, SAMPLES - 1);
    for (let i = 0; i < SAMPLES; i++) fillBin(i, endSec, cycle, shown, dtBin);
    bufferEndSec = endSec;
    bufferWindowSec = viewWindowSec;
    buffersDirty = false;
  }

  /**
   * Advance the rolling strip by sampling only new columns.
   * Full rebuild on scrub-back, big jumps, finding/upload changes, or window resize.
   */
  function syncBuffers(elapsedSec: number, cycle: number, shown: Set<LeadId>) {
    const dtBin = viewWindowSec / Math.max(1, SAMPLES - 1);
    if (
      buffersDirty ||
      !Number.isFinite(bufferEndSec) ||
      bufferWindowSec !== viewWindowSec
    ) {
      rebuildBuffers(elapsedSec, cycle, shown);
      return;
    }

    const delta = elapsedSec - bufferEndSec;
    if (delta < -dtBin * 0.5 || delta > viewWindowSec * 0.75) {
      rebuildBuffers(elapsedSec, cycle, shown);
      return;
    }

    const shiftBins = Math.floor(delta / dtBin + 1e-9);
    if (shiftBins <= 0) return;

    // Large catch-up (tab throttle / speed-up): full rebuild is cheaper than filling hundreds of bins
    if (shiftBins > SAMPLES / 5) {
      rebuildBuffers(elapsedSec, cycle, shown);
      return;
    }

    const n = shiftBins;
    for (const lead of LEADS) {
      const buf = buffers[lead];
      buf.copyWithin(0, n);
    }
    rhythmBuffer.copyWithin(0, n);
    markBuf.copyWithin(0, n);
    for (const lead of LEADS) leadMarkBufs[lead].copyWithin(0, n);
    rhythmMarkBuf.copyWithin(0, n);
    const newEnd = bufferEndSec + n * dtBin;
    for (let i = SAMPLES - n; i < SAMPLES; i++) fillBin(i, newEnd, cycle, shown, dtBin);
    bufferEndSec = newEnd;
  }

  function update(elapsedSec: number) {
    const cycle = effectiveCycle();
    paintCycleSec = cycle;
    paintRhythmCycleSec =
      upload?.rhythmSignal && upload.rhythmDurationSec
        ? upload.rhythmDurationSec
        : cycle;
    const tCycle =
      customAbsolute && customTCycleAt
        ? ((customTCycleAt(elapsedSec) % 1) + 1) % 1
        : ((((elapsedSec + phaseOffsetSec) % cycle) + cycle) % cycle) / cycle;
    const sample = sampleAt(tCycle, elapsedSec);
    // Uploads drive the heart from the lead II strip, not from the grid loop above.
    simOut = upload && !customAbsolute ? sampleUploadSim(upload, elapsedSec) : null;
    const shown = new Set(displayLeads());
    const layout = upload?.layout ?? "full12";
    const available = displayLeads();
    const labelFor = (lead: LeadId) => upload?.leadLabels?.[lead] ?? lead;
    const rhythmLead = available.includes("II")
      ? "II"
      : available[0] ?? "II";

    // Match classic paper: grid cells = 1 column window; rhythm strip = full width at same speed.
    // For uploads, size the column to the extracted lead duration so the full crop
    // is visible (fixed 2.0s was chopping ~2.5s paper columns / widened split boxes).
    const isChannels = displayMode === "channels";
    const isSingleOrPair =
      !isChannels &&
      (layout === "telemetry" ||
        available.length === 1 ||
        layout === "rhythm" ||
        available.length === 2);
    const isSixPack = !isChannels && (layout === "limb6" || layout === "precordial6");
    const showRhythmStrip =
      !isChannels &&
      !isSingleOrPair &&
      !isSixPack &&
      (layout === "full12" || shown.has("II") || available.length >= 6);
    const columnSec = upload
      ? Math.max(0.75, Math.min(6, upload.durationSec))
      : COLUMN_WINDOW_SEC;
    const stripSec =
      upload?.rhythmDurationSec && upload.rhythmDurationSec > columnSec * 1.15
        ? Math.min(30, upload.rhythmDurationSec)
        : upload
          ? columnSec * GRID_COLS
          : MAX_WINDOW_SEC;
    viewWindowSec = isChannels || showRhythmStrip ? stripSec : columnSec;
    const gridFromFrac = showRhythmStrip ? Math.max(0, 1 - columnSec / viewWindowSec) : 0;

    const pad = 2;
    const traceW = Math.max(1, cssW - pad * 2);
    // Size small boxes so the full-width strip's time span is exact on paper
    // (1 large box = 5 small = LARGE_BOX_SEC).
    const largeBoxesAcross = viewWindowSec / LARGE_BOX_SEC;
    paperMmPx = traceW / (largeBoxesAcross * SMALL_PER_LARGE);

    syncBuffers(elapsedSec, cycle, shown);

    const c = ctx!;
    c.clearRect(0, 0, cssW, cssH);

    const barH = Math.max(28, Math.min(36, cssH * 0.07));
    drawCycleBar(0, barH, (simOut?.sample ?? sample).mark);

    const gridTop = barH + 4;
    caliperTop = gridTop;

    // Stacked 12-channel monitor: one full-width row per lead.
    // Paint chrome → waves → overlays so tall QRS can spill across rows.
    if (isChannels) {
      const pack = LEADS;
      const rowH = (cssH - gridTop - 4) / pack.length;
      const cursorLocal = cssW - pad * 2 - 6;
      paintSpillingLeadCells(
        pack.map((lead, i) => ({
          lead,
          x: pad,
          y: gridTop + i * rowH,
          w: cssW - pad * 2,
          h: Math.max(1, rowH - 1),
          cursorXLocal: cursorLocal,
          opts: {
            label: labelFor(lead),
            missing: upload ? !shown.has(lead) : false,
            fromFrac: 0,
            toFrac: 1,
          },
        })),
      );
      return finishFrame(sample, tCycle);
    }

    // Telemetry / single-channel: one large strip
    if (layout === "telemetry" || available.length === 1) {
      const rhythmH = cssH - gridTop - 4;
      paintSpillingLeadCells([
        {
          lead: rhythmLead,
          x: pad,
          y: gridTop,
          w: cssW - pad * 2,
          h: rhythmH,
          cursorXLocal: cssW - pad * 2 - 6,
          opts: {
            label: `${labelFor(rhythmLead)}${layout === "telemetry" ? "  telemetry" : ""}`,
          },
        },
      ]);
      return finishFrame(sample, tCycle);
    }

    // Rhythm-only pair: stacked full-width strips
    if (layout === "rhythm" || available.length === 2) {
      const rowH = (cssH - gridTop - 4) / available.length;
      paintSpillingLeadCells(
        available.map((lead, i) => ({
          lead,
          x: pad,
          y: gridTop + i * rowH,
          w: cssW - pad * 2,
          h: rowH - 2,
          cursorXLocal: cssW - pad * 2 - 6,
          opts: { label: labelFor(lead) },
        })),
      );
      return finishFrame(sample, tCycle);
    }

    // 6-lead packs
    if (layout === "limb6" || layout === "precordial6") {
      const cols = 3;
      const rows = 2;
      const gridH = cssH - gridTop - 4;
      const colW = (cssW - pad * 2) / cols;
      const rowH = gridH / rows;
      const pack =
        layout === "limb6"
          ? (["I", "II", "III", "aVR", "aVL", "aVF"] as LeadId[])
          : (["V1", "V2", "V3", "V4", "V5", "V6"] as LeadId[]);
      paintSpillingLeadCells(
        pack.map((lead, i) => {
          const col = i % cols;
          const row = Math.floor(i / cols);
          return {
            lead,
            x: pad + col * colW,
            y: gridTop + row * rowH,
            w: colW,
            h: rowH,
            cursorXLocal: colW - 6,
            opts: { missing: !shown.has(lead) },
          };
        }),
      );
      return finishFrame(sample, tCycle);
    }

    // Partial / full12: classic 3×4 with missing leads dimmed; rhythm if II present
    const showRhythm = showRhythmStrip;
    const rhythmH = showRhythm ? Math.max(52, cssH * 0.18) : 0;
    const gridH = cssH - gridTop - rhythmH - 4;
    const colW = (cssW - pad * 2) / GRID_COLS;
    const rowH = gridH / 3;
    const cursorLocal = colW - 6;

    const gridCells: Array<{
      lead: LeadId;
      x: number;
      y: number;
      w: number;
      h: number;
      cursorXLocal: number;
      opts?: {
        missing?: boolean;
        fromFrac?: number;
        toFrac?: number;
        useRhythmBuffer?: boolean;
        restartCycleSec?: number;
        spillWave?: boolean;
      };
    }> = [];
    for (let col = 0; col < GRID_COLS; col++) {
      for (let row = 0; row < 3; row++) {
        const lead = LEAD_GRID[col]![row]!;
        gridCells.push({
          lead,
          x: pad + col * colW,
          y: gridTop + row * rowH,
          w: colW,
          h: rowH,
          cursorXLocal: cursorLocal,
          opts: {
            missing: upload ? !shown.has(lead) : false,
            fromFrac: gridFromFrac,
            toFrac: 1,
          },
        });
      }
    }

    let ry = 0;
    if (showRhythm) {
      ry = gridTop + gridH + 2;
      gridCells.push({
        lead: rhythmLead,
        x: pad,
        y: ry,
        w: cssW - pad * 2,
        h: rhythmH - 2,
        cursorXLocal: cssW - pad * 2 - 6,
        opts: {
          fromFrac: 0,
          toFrac: 1,
          useRhythmBuffer: !!upload?.rhythmSignal,
          restartCycleSec: paintRhythmCycleSec,
          // Keep the bottom strip self-contained — no playhead/wave through the grid.
          spillWave: false,
        },
      });
    }

    paintSpillingLeadCells(gridCells);

    if (showRhythm) {
      c.fillStyle = "#3db8c8";
      c.font = '600 10px "IBM Plex Mono", monospace';
      c.textAlign = "left";
      c.textBaseline = "top";
      const tag = upload
        ? `${rhythmLead}  uploaded`
        : customSample
          ? `${rhythmLead}  stimulated`
          : `${rhythmLead}  rhythm`;
      c.fillText(tag, pad + 6, ry + 5);
    }

    return finishFrame(sample, tCycle);
  }

  resize();

  return {
    canvas,
    setFinding,
    setCycleSec,
    getCycleSec,
    setUpload,
    setSegmentHighlight,
    segmentHighlightAvailable,
    uploadSimActive,
    refreshSegments: invalidateBuffers,
    setPhaseOffsetSec,
    setCustomSample,
    onScrub,
    setCalipersEnabled,
    setCalipersMarch,
    clearCalipers,
    getCalipers,
    getCalipersReadout,
    onCalipersChange,
    setDisplayMode,
    getDisplayMode,
    update,
    resize,
    getWindowSec: () => viewWindowSec,
  };
}
