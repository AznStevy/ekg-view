/**
 * Background cycle segmentation for uploaded traces: sends each strip to a worker running
 * the OpenECG model, then writes the result onto the upload (`marks` / `rhythmMarks` /
 * `leadMarks`). The trace is usable immediately; marks arrive later (a second or two after
 * the first upload, which also downloads the model).
 */
import type { LeadId } from "./ekgWaveforms";
import type { UploadedEkg } from "./ekgUpload";
import type { SegmentRequest, SegmentResponse } from "./ecgSegment.worker";

const MODEL_URL = `${import.meta.env.BASE_URL}models/openecg-codec.onnx`;

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, (res: SegmentResponse) => void>();
const inFlight = new WeakMap<UploadedEkg, Promise<boolean>>();

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./ecgSegment.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (ev: MessageEvent<SegmentResponse>) => {
    pending.get(ev.data.id)?.(ev.data);
    pending.delete(ev.data.id);
  };
  worker.onerror = (ev) => {
    // A worker that fails to boot never answers; fail everything waiting and start fresh next time.
    for (const [id, done] of pending) done({ id, ok: false, error: ev.message || "worker error" });
    pending.clear();
    worker?.terminate();
    worker = null;
  };
  return worker;
}

function request(strips: SegmentRequest["strips"]): Promise<SegmentResponse> {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    const msg: SegmentRequest = { id, modelUrl: new URL(MODEL_URL, location.href).href, strips };
    getWorker().postMessage(msg);
  });
}

/**
 * Groups the leads of a paper snapshot by page column. Leads in one column were recorded
 * together; different columns are different slices of time, so their beats do not line up.
 * Null when the leads are simultaneous (digital files, a single column) and one set of marks fits all.
 */
function pageColumns(upload: UploadedEkg): LeadId[][] | null {
  if (upload.sourceKind !== "image" || !upload.splitRegions) return null;
  const cols: { x0: number; x1: number; leads: LeadId[] }[] = [];
  const regions = upload.splitRegions
    .filter((r): r is typeof r & { lead: LeadId } => r.lead !== "rhythm" && !!upload.leadSignals[r.lead])
    .sort((a, b) => a.x0 - b.x0);
  for (const r of regions) {
    const col = cols.find((c) => {
      const overlap = Math.min(c.x1, r.x1) - Math.max(c.x0, r.x0);
      return overlap > 0.5 * Math.min(c.x1 - c.x0, r.x1 - r.x0);
    });
    if (col) {
      col.leads.push(r.lead);
      col.x0 = Math.min(col.x0, r.x0);
      col.x1 = Math.max(col.x1, r.x1);
    } else {
      cols.push({ x0: r.x0, x1: r.x1, leads: [r.lead] });
    }
  }
  return cols.length > 1 ? cols.map((c) => c.leads) : null;
}

/**
 * The lead to run the model on for a column: the clearest one, preferring an upright QRS
 * (the model reads lead II-like leads best, and aVR is upside down).
 */
function bestLead(upload: UploadedEkg, leads: LeadId[]): LeadId {
  let best = leads[0]!;
  let bestScore = -1;
  for (const lead of leads) {
    const sorted = Float32Array.from(upload.leadSignals[lead]!).sort();
    const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
    const median = at(0.5);
    const range = at(0.99) - at(0.01);
    const upright = at(0.995) - median >= median - at(0.005);
    const score = range * (upright ? 1 : 0.5);
    if (score > bestScore) {
      bestScore = score;
      best = lead;
    }
  }
  return best;
}

/**
 * Segments `upload` in the background. Resolves true once its marks are set, false when
 * the model could not run (the trace then simply stays unsegmented).
 */
export function segmentUpload(upload: UploadedEkg): Promise<boolean> {
  if (upload.marks) return Promise.resolve(true);
  const existing = inFlight.get(upload);
  if (existing) return existing;

  const rateHz = upload.signal.length / Math.max(0.001, upload.durationSec);
  // Simultaneous leads need one strip (the main signal). A paper snapshot gets one strip per
  // page column, each from that column's clearest lead (the main signal's lead, usually II,
  // is not always the cleanest). The rhythm strip comes last.
  const columns = pageColumns(upload);
  const strips: SegmentRequest["strips"] = [];
  const columnStrip = new Map<LeadId[], number>();
  for (const leads of columns ?? []) {
    columnStrip.set(leads, strips.length);
    strips.push({ signal: upload.leadSignals[bestLead(upload, leads)]!.slice(), rateHz });
  }
  // The strip behind `marks`, which drives the phase bar: the column holding the main signal.
  const signalLead = (Object.keys(upload.leadSignals) as LeadId[]).find(
    (l) => upload.leadSignals[l] === upload.signal,
  );
  const signalColumn = columns?.find((leads) => signalLead && leads.includes(signalLead));
  let mainStrip = signalColumn ? columnStrip.get(signalColumn)! : -1;
  if (mainStrip < 0) {
    mainStrip = strips.length;
    strips.push({ signal: upload.signal.slice(), rateHz });
  }
  const rhythm = upload.rhythmSignal;
  const rhythmStrip = rhythm ? strips.length : -1;
  if (rhythm) {
    const sec = upload.rhythmDurationSec ?? upload.durationSec * (rhythm.length / upload.signal.length);
    strips.push({ signal: rhythm.slice(), rateHz: rhythm.length / Math.max(0.001, sec) });
  }

  const job = request(strips).then((res) => {
    if (!res.ok) {
      console.warn("EKG segmentation unavailable:", res.error);
      return false;
    }
    if (rhythm) upload.rhythmMarks = res.marks[rhythmStrip];
    if (columns) {
      const leadMarks: NonNullable<UploadedEkg["leadMarks"]> = {};
      for (const leads of columns) {
        const marks = res.marks[columnStrip.get(leads)!]!;
        for (const lead of leads) leadMarks[lead] = marks;
      }
      upload.leadMarks = leadMarks;
    }
    // Last: `marks` is what says the upload has been segmented.
    upload.marks = res.marks[mainStrip];
    return true;
  });
  inFlight.set(upload, job);
  return job;
}
