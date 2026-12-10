import type { FindingId, SegmentId } from "./findings";
import type { BranchWindow } from "./pathwayTiming";
import type { CaptureFocus } from "./ectopyFocus";
import {
  sampleStimulated,
  stimKind,
  stimTimingFor,
  type StimKind,
  type StimSiteRef,
  type WaveSample,
} from "./ekgWaveforms";

export type StimSite = StimSiteRef;
export type { StimKind };

export type StimState = {
  /** Armed: next click on a pathway sets the pace site */
  armed: boolean;
  site: StimSite | null;
  /** Pacing rate used when not synced to the main rate */
  bpm: number;
  /** Follow the main Rate control */
  sync: boolean;
  /**
   * Where a click lands: `auto` takes a pathway under the cursor else the wall,
   * `surface` the first surface the ray meets, `conduction` the nearest visible pathway.
   */
  snap: StimSnap;
};

export type StimSnap = "auto" | "surface" | "conduction";

export const STIM_SNAP_OPTIONS: { id: StimSnap; label: string; title: string }[] = [
  { id: "auto", label: "Auto", title: "Pathway under the cursor, otherwise the chamber wall" },
  { id: "surface", label: "Surface", title: "Exactly where the click meets the first surface" },
  { id: "conduction", label: "Conduction", title: "Snap to the nearest visible conduction pathway" },
];

export function stimKindLabel(site: StimSite): string {
  const kind = classifyStim(site.segmentId);
  if (kind === "atrial") return "Atrial capture";
  if (kind === "junctional") return "Junctional / His capture";
  return "Ventricular capture";
}

export function stimLabel(site: StimSite): string {
  return `Stim · ${site.name}`;
}

export function stimDetail(site: StimSite): string {
  const kind = classifyStim(site.segmentId);
  const map: Record<string, string> = {
    atrial: "Atrial pace → AV → His–Purkinje · narrow QRS",
    junctional: "AV / His pace · retrograde P · narrow QRS",
    rightVent: "RV / right bundle pace · LBBB-like wide QRS",
    leftVent: "LV / left bundle pace · RBBB-like wide QRS",
    accessory: "Accessory pathway pace · preexcited wide QRS",
    ventricular: "Ventricular myocardium pace · wide QRS",
  };
  return map[kind] ?? "Paced from selected conduction site";
}

export function classifyStim(id: SegmentId): StimKind {
  return stimKind(id);
}

/**
 * Map a grey anatomy-guide label to a conduction segment used for pace
 * schedule / ECG morphology (guides themselves are not impulse pathways).
 */
export function stimSegmentForGuide(name: string): SegmentId {
  const n = name.toLowerCase();
  if (n.includes("mitral")) return "myocardiumV";
  if (n.includes("svc")) return "sa";
  if (n.includes("fossa")) return "internodal";
  if (n.includes("tricuspid") || n.includes("ivc") || n.includes("eustachian") || n.includes("coronary") || n.includes("cs ")) {
    return "flutter";
  }
  return "myocardiumA";
}

export function stimTissue(site: StimSite): "atrial" | "ventricular" {
  return classifyStim(site.segmentId) === "atrial" ? "atrial" : "ventricular";
}

/**
 * Pacing finding whose model timing (QRS / T windows, contraction gating) matches the
 * stimulated beat. Only the model sees this; the strip and UI keep the stim sample.
 */
export function stimProxyFinding(site: StimSite): FindingId {
  const kind = classifyStim(site.segmentId);
  if (kind === "atrial") return "pacedAtrial";
  if (kind === "junctional") return "pacedHis";
  return "pacedVentricular";
}

/** Capture foci seeded at the clicked site (plus retrograde atrial spread for junctional pacing). */
export function stimCaptureFoci(site: StimSite): CaptureFocus[] {
  if (!site.pos) return [];
  const kind = classifyStim(site.segmentId);
  const { spike, capture } = stimTimingFor(kind);
  const color = 0xf0c040;
  if (kind === "atrial") {
    return [
      { pos: site.pos, color, t0: capture, fireT0: spike, speed: 0.09, waveDur: 0.48, fireDur: 0.1, tissue: "atrial", label: "stim" },
    ];
  }
  if (kind === "junctional") {
    return [
      { pos: site.pos, color, t0: capture, fireT0: spike, speed: 0.08, waveDur: 0.28, fireDur: 0.1, tissue: "ventricular", capture: "conduction", label: "stim" },
      // Retrograde atrial activation leaves the AV junction just after the QRS (no marker flash).
      { pos: site.pos, color, t0: 0.4, speed: 0.09, waveDur: 0.4, fireDur: 0, tissue: "atrial", label: "stim-retro" },
    ];
  }
  const conduction = kind === "rightVent" || kind === "leftVent";
  return [
    {
      pos: site.pos,
      color,
      t0: capture,
      fireT0: spike,
      speed: conduction ? 0.1 : 0.12,
      waveDur: 0.42,
      fireDur: 0.1,
      tissue: "ventricular",
      capture: conduction ? "conduction" : "myocardium",
      label: "stim",
    },
  ];
}

/** Pathway schedule starting at the paced site (same timing as the stim strip) */
export function branchesFromStim(site: StimSite): BranchWindow[] {
  const kind = classifyStim(site.segmentId);
  const u = Math.max(0, Math.min(1, site.pathU));
  const ci = site.curveIndex;
  const out: BranchWindow[] = [];

  if (kind === "atrial") {
    // Impulse leaves the site both ways along the clicked tract, then the normal AV cascade.
    out.push({ id: site.segmentId, curveIndex: ci, t0: 0.08, t1: 0.2, group: "atrial", u0: u, u1: 1 });
    if (u > 0.05) {
      out.push({ id: site.segmentId, curveIndex: ci, t0: 0.08, t1: 0.16, group: "atrial", u0: u, u1: 0 });
    }
    out.push(
      { id: "av", t0: 0.22, t1: 0.33, group: "av-delay" },
      { id: "his", t0: 0.33, t1: 0.39, group: "his" },
      { id: "rbb", t0: 0.36, t1: 0.47, group: "bundles" },
      { id: "lbb", t0: 0.36, t1: 0.46, group: "bundles" },
      { id: "lbba", t0: 0.38, t1: 0.49, group: "fascicles" },
      { id: "lbbp", t0: 0.38, t1: 0.49, group: "fascicles" },
      { id: "purkinjeR", t0: 0.4, t1: 0.52, group: "purkinje" },
      { id: "purkinjeL", t0: 0.4, t1: 0.52, group: "purkinje" },
    );
    return out;
  }

  if (kind === "junctional") {
    out.push({ id: site.segmentId, curveIndex: ci, t0: 0.3, t1: 0.36, group: "his", u0: u, u1: 1 });
    if (site.segmentId !== "his") out.push({ id: "his", t0: 0.33, t1: 0.4, group: "his" });
    out.push(
      { id: "rbb", t0: 0.36, t1: 0.47, group: "bundles" },
      { id: "lbb", t0: 0.36, t1: 0.46, group: "bundles" },
      { id: "lbba", t0: 0.38, t1: 0.49, group: "fascicles" },
      { id: "lbbp", t0: 0.38, t1: 0.49, group: "fascicles" },
      { id: "purkinjeR", t0: 0.4, t1: 0.52, group: "purkinje" },
      { id: "purkinjeL", t0: 0.4, t1: 0.52, group: "purkinje" },
      // Retrograde through the node into the atria
      { id: "av", t0: 0.34, t1: 0.42, group: "av-delay", reverse: true },
      { id: "internodal", t0: 0.4, t1: 0.5, group: "atrial", reverse: true },
    );
    return out;
  }

  // Ventricular / bundle / Purkinje / accessory origin — capture just after the spike
  const id: SegmentId = kind === "accessory" ? "accessory" : site.segmentId;
  out.push({ id, curveIndex: ci, t0: 0.19, t1: 0.32, group: "ectopy", u0: u, u1: 1 });
  if (u > 0.08) out.push({ id, curveIndex: ci, t0: 0.19, t1: 0.28, group: "ectopy", u0: u, u1: 0 });

  if (kind === "rightVent") {
    out.push(
      { id: "rbb", t0: 0.2, t1: 0.29, group: "ectopy", reverse: true },
      { id: "purkinjeL", t0: 0.26, t1: 0.37, group: "ectopy" },
      { id: "lbb", t0: 0.27, t1: 0.35, group: "ectopy" },
    );
  } else if (kind === "leftVent") {
    out.push(
      { id: "lbb", t0: 0.2, t1: 0.29, group: "ectopy", reverse: true },
      { id: "purkinjeR", t0: 0.26, t1: 0.37, group: "ectopy" },
      { id: "rbb", t0: 0.27, t1: 0.35, group: "ectopy" },
    );
  } else {
    out.push(
      { id: "purkinjeL", t0: 0.24, t1: 0.37, group: "ectopy" },
      { id: "purkinjeR", t0: 0.25, t1: 0.37, group: "ectopy" },
    );
  }
  return out;
}

export function sampleStim(site: StimSite, t: number): WaveSample {
  return sampleStimulated(site, t);
}
