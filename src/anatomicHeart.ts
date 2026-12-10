import * as THREE from "three";
import heartFile from "./data/heart.json";

export type HeartStyle = "anatomic" | "simplified";
export type ChamberId = "lv" | "rv" | "la" | "ra" | "septum";
export type Pt = [number, number, number];

type HeartPartJson = {
  id: string;
  positions: number[];
  indices: number[];
};

type ChamberCloud = {
  id: string;
  positions: number[];
  centroid: THREE.Vector3;
  count: number;
};

const CHAMBER_IDS = ["lv", "rv", "la", "ra"] as const;
const VESSEL_IDS = new Set(["aorta", "pa", "arch"]);

const HEART_PART_COLOR: Record<string, number> = {
  lv: 0xb14a40,
  rv: 0x94404a,
  la: 0x86424c,
  ra: 0x7a3e4a,
  aorta: 0xc15a50,
  arch: 0xc15a50,
  pa: 0x6e4c58,
};

const parts = (heartFile as { parts: HeartPartJson[] }).parts;

const clouds: Record<Exclude<ChamberId, "septum">, ChamberCloud> = {
  lv: makeCloud("lv"),
  rv: makeCloud("rv"),
  la: makeCloud("la"),
  ra: makeCloud("ra"),
};

/** Great-vessel roots — used to find the semilunar valves and outflow orifices. */
const vesselClouds = {
  aorta: makeCloud("aorta"),
  pa: makeCloud("pa"),
};

function makeCloud(id: string): ChamberCloud {
  const part = parts.find((p) => p.id === id);
  const positions = part?.positions ?? [];
  const count = Math.floor(positions.length / 3);
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < count; i++) {
    sx += positions[i * 3]!;
    sy += positions[i * 3 + 1]!;
    sz += positions[i * 3 + 2]!;
  }
  const n = Math.max(1, count);
  return {
    id,
    positions,
    count,
    centroid: new THREE.Vector3(sx / n, sy / n, sz / n),
  };
}

function nearestOnCloud(
  cloud: ChamberCloud,
  x: number,
  y: number,
  z: number,
): { x: number; y: number; z: number; d2: number; i: number } {
  let best = Infinity;
  let bx = x;
  let by = y;
  let bz = z;
  let bi = 0;
  const pos = cloud.positions;
  for (let i = 0; i < cloud.count; i++) {
    const px = pos[i * 3]!;
    const py = pos[i * 3 + 1]!;
    const pz = pos[i * 3 + 2]!;
    const d2 = (px - x) * (px - x) + (py - y) * (py - y) + (pz - z) * (pz - z);
    if (d2 < best) {
      best = d2;
      bx = px;
      by = py;
      bz = pz;
      bi = i;
    }
  }
  return { x: bx, y: by, z: bz, d2: best, i: bi };
}

function pickVertex(
  cloud: ChamberCloud,
  score: (x: number, y: number, z: number) => number,
  pred?: (x: number, y: number, z: number) => boolean,
): Pt {
  let best = -Infinity;
  let bx = cloud.centroid.x;
  let by = cloud.centroid.y;
  let bz = cloud.centroid.z;
  const pos = cloud.positions;
  for (let i = 0; i < cloud.count; i++) {
    const x = pos[i * 3]!;
    const y = pos[i * 3 + 1]!;
    const z = pos[i * 3 + 2]!;
    if (pred && !pred(x, y, z)) continue;
    const s = score(x, y, z);
    if (s > best) {
      best = s;
      bx = x;
      by = y;
      bz = z;
    }
  }
  return [bx, by, bz];
}

function lerpPt(a: Pt, b: Pt, t: number): Pt {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function distPt(a: Pt, b: Pt): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function inward(p: Pt, chamber: Exclude<ChamberId, "septum">, t = 0.14): Pt {
  const c = clouds[chamber].centroid;
  return [p[0] + (c.x - p[0]) * t, p[1] + (c.y - p[1]) * t, p[2] + (c.z - p[2]) * t];
}

/** Mid-septal point: halfway between nearest LV and RV surface samples. */
export function projectToSeptum(p: Pt): Pt {
  const lv = nearestOnCloud(clouds.lv, p[0], p[1], p[2]);
  const rv = nearestOnCloud(clouds.rv, p[0], p[1], p[2]);
  return [(lv.x + rv.x) * 0.5, (lv.y + rv.y) * 0.5, (lv.z + rv.z) * 0.5];
}

/** RV or LV septal endocardium (the face that looks at the other ventricle). */
export function projectToSeptalFace(p: Pt, side: "lv" | "rv"): Pt {
  const self = nearestOnCloud(clouds[side], p[0], p[1], p[2]);
  const other = nearestOnCloud(clouds[side === "lv" ? "rv" : "lv"], self.x, self.y, self.z);
  const mid: Pt = [(self.x + other.x) * 0.5, (self.y + other.y) * 0.5, (self.z + other.z) * 0.5];
  return [
    self.x * 0.62 + mid[0] * 0.38,
    self.y * 0.62 + mid[1] * 0.38,
    self.z * 0.62 + mid[2] * 0.38,
  ];
}

export function snapToChamber(p: Pt, chamber: ChamberId, maxDist = 0.45): Pt {
  if (chamber === "septum") return projectToSeptum(p);
  const hit = nearestOnCloud(clouds[chamber], p[0], p[1], p[2]);
  const dist = Math.sqrt(hit.d2);
  const surface: Pt =
    dist > maxDist
      ? [
          p[0] + ((hit.x - p[0]) * maxDist) / dist,
          p[1] + ((hit.y - p[1]) * maxDist) / dist,
          p[2] + ((hit.z - p[2]) * maxDist) / dist,
        ]
      : [hit.x, hit.y, hit.z];
  return inward(surface, chamber, chamber === "ra" || chamber === "la" ? 0.05 : 0.12);
}

function resamplePolyline(pts: Pt[], samples: number): Pt[] {
  if (pts.length === 0) return [];
  if (pts.length === 1 || samples <= 1) return [pts[0]!];
  const n = Math.max(2, samples);
  const seg: number[] = [0];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += distPt(pts[i - 1]!, pts[i]!);
    seg.push(total);
  }
  if (total < 1e-8) return [pts[0]!, pts[pts.length - 1]!];
  const out: Pt[] = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const target = (i / (n - 1)) * total;
    while (j + 1 < seg.length && seg[j + 1]! < target) j++;
    const a = pts[j]!;
    const b = pts[Math.min(pts.length - 1, j + 1)]!;
    const span = Math.max(1e-8, seg[j + 1]! - seg[j]!);
    out.push(lerpPt(a, b, (target - seg[j]!) / span));
  }
  out[0] = pts[0]!;
  out[out.length - 1] = pts[pts.length - 1]!;
  return out;
}

function smoothPolyline(pts: Pt[], passes = 2): Pt[] {
  if (pts.length < 3) return pts;
  let cur = pts.map((p) => [...p] as Pt);
  for (let p = 0; p < passes; p++) {
    const next = cur.map((q) => [...q] as Pt);
    for (let i = 1; i < cur.length - 1; i++) {
      next[i] = [
        cur[i - 1]![0] * 0.25 + cur[i]![0] * 0.5 + cur[i + 1]![0] * 0.25,
        cur[i - 1]![1] * 0.25 + cur[i]![1] * 0.5 + cur[i + 1]![1] * 0.25,
        cur[i - 1]![2] * 0.25 + cur[i]![2] * 0.5 + cur[i + 1]![2] * 0.25,
      ];
    }
    cur = next;
  }
  return cur;
}

function snapPolyline(cloud: ChamberCloud, pts: Pt[]): Pt[] {
  return pts.map((p) => {
    const h = nearestOnCloud(cloud, p[0], p[1], p[2]);
    return [h.x, h.y, h.z] as Pt;
  });
}

/** Drop hairpin vertices so Catmull-Rom cannot fold back on itself. */
function stripHairpins(pts: Pt[]): Pt[] {
  if (pts.length < 3) return pts;
  const out: Pt[] = [pts[0]!];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1]!;
    const b = pts[i]!;
    const c = pts[i + 1]!;
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const bcx = c[0] - b[0];
    const bcy = c[1] - b[1];
    const bcz = c[2] - b[2];
    const ab = Math.hypot(abx, aby, abz);
    const bc = Math.hypot(bcx, bcy, bcz);
    if (ab < 1e-5) continue;
    const dot = (abx * bcx + aby * bcy + abz * bcz) / (ab * Math.max(bc, 1e-5));
    if (dot < -0.18) continue;
    out.push(b);
  }
  out.push(pts[pts.length - 1]!);
  return out.length >= 2 ? out : pts;
}

/**
 * Walk a chamber wall from `from` to `to` by sweeping along Y (long axis).
 * Scoring includes distance to the previous sample so the path cannot jump
 * across a cavity to the opposite wall — that was the His–Purkinje kink.
 */
export function surfacePath(
  chamber: Exclude<ChamberId, "septum">,
  from: Pt,
  to: Pt,
  samples = 8,
): Pt[] {
  const cloud = clouds[chamber];
  const n = Math.max(4, samples);
  const pos = cloud.positions;
  const start = nearestOnCloud(cloud, from[0], from[1], from[2]);
  const end = nearestOnCloud(cloud, to[0], to[1], to[2]);
  const raw: Pt[] = [[start.x, start.y, start.z]];
  let px = start.x;
  let py = start.y;
  let pz = start.z;
  const ySpan = Math.abs(start.y - end.y);
  const band = Math.max(0.1, ySpan / (n * 0.65));
  for (let i = 1; i < n - 1; i++) {
    const t = i / (n - 1);
    const tx = start.x + (end.x - start.x) * t;
    const ty = start.y + (end.y - start.y) * t;
    const tz = start.z + (end.z - start.z) * t;
    let best = Infinity;
    let bx = tx;
    let by = ty;
    let bz = tz;
    for (let v = 0; v < cloud.count; v++) {
      const x = pos[v * 3]!;
      const y = pos[v * 3 + 1]!;
      const z = pos[v * 3 + 2]!;
      if (Math.abs(y - ty) > band) continue;
      const dPrev = Math.hypot(x - px, y - py, z - pz);
      const dTgt = Math.hypot(x - tx, y - ty, z - tz);
      const s = dTgt + 1.25 * dPrev;
      if (s < best) {
        best = s;
        bx = x;
        by = y;
        bz = z;
      }
    }
    if (!Number.isFinite(best)) {
      const h = nearestOnCloud(cloud, tx, ty, tz);
      bx = h.x;
      by = h.y;
      bz = h.z;
    }
    raw.push([bx, by, bz]);
    px = bx;
    py = by;
    pz = bz;
  }
  raw.push([end.x, end.y, end.z]);
  let faired = stripHairpins(smoothPolyline(raw, 3));
  faired = snapPolyline(cloud, faired);
  faired = stripHairpins(smoothPolyline(faired, 2));
  const inset = chamber === "ra" || chamber === "la" ? 0.045 : 0.08;
  return resamplePolyline(faired, Math.max(6, samples)).map((p) => inward(p, chamber, inset));
}

export function surfaceChain(
  chamber: Exclude<ChamberId, "septum">,
  waypoints: Pt[],
  samplesPerLeg = 6,
): Pt[] {
  if (waypoints.length === 0) return [];
  if (waypoints.length === 1) return [waypoints[0]!];
  const out: Pt[] = [];
  for (let i = 0; i < waypoints.length - 1; i++) {
    const leg = surfacePath(chamber, waypoints[i]!, waypoints[i + 1]!, samplesPerLeg);
    if (i === 0) out.push(...leg);
    else out.push(...leg.slice(1));
  }
  return out;
}

function robustMean(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const a = Math.floor(s.length * 0.22);
  const b = Math.max(a + 1, Math.ceil(s.length * 0.78));
  const slice = s.slice(a, b);
  let t = 0;
  for (const v of slice) t += v;
  return t / slice.length;
}

type SeptalSample = { mid: Pt; lv: Pt; rv: Pt; y: number };

/** Smooth basal→apical samples along the LV–RV contact band. */
function buildSeptalSpine(count = 16): SeptalSample[] {
  const lv = clouds.lv;
  const hits: Array<{ mid: Pt; lv: Pt; rv: Pt }> = [];
  for (let i = 0; i < lv.count; i++) {
    const x = lv.positions[i * 3]!;
    const y = lv.positions[i * 3 + 1]!;
    const z = lv.positions[i * 3 + 2]!;
    const rv = nearestOnCloud(clouds.rv, x, y, z);
    if (Math.sqrt(rv.d2) > 0.26) continue;
    hits.push({
      lv: [x, y, z],
      rv: [rv.x, rv.y, rv.z],
      mid: [(x + rv.x) * 0.5, (y + rv.y) * 0.5, (z + rv.z) * 0.5],
    });
  }
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const h of hits) {
    yMin = Math.min(yMin, h.mid[1]);
    yMax = Math.max(yMax, h.mid[1]);
  }
  const samples: SeptalSample[] = [];
  const n = Math.max(4, count);
  for (let i = 0; i < n; i++) {
    const y = yMax + (yMin - yMax) * (i / (n - 1));
    const half = (yMax - yMin) / (n * 1.15);
    const band = hits.filter((h) => Math.abs(h.mid[1] - y) <= half);
    const use = band.length >= 6 ? band : hits.filter((h) => Math.abs(h.mid[1] - y) <= half * 1.8);
    if (!use.length) continue;
    const mid: Pt = [
      robustMean(use.map((h) => h.mid[0])),
      y,
      robustMean(use.map((h) => h.mid[2])),
    ];
    const lvPt: Pt = [
      robustMean(use.map((h) => h.lv[0])),
      robustMean(use.map((h) => h.lv[1])),
      robustMean(use.map((h) => h.lv[2])),
    ];
    const rvPt: Pt = [
      robustMean(use.map((h) => h.rv[0])),
      robustMean(use.map((h) => h.rv[1])),
      robustMean(use.map((h) => h.rv[2])),
    ];
    samples.push({ mid, lv: lvPt, rv: rvPt, y });
  }
  const mids = smoothPolyline(
    samples.map((s) => s.mid),
    6,
  );
  const lvs = smoothPolyline(
    samples.map((s) => s.lv),
    6,
  );
  const rvs = smoothPolyline(
    samples.map((s) => s.rv),
    6,
  );
  return samples.map((_, i) => ({
    y: mids[i]![1],
    mid: mids[i]!,
    lv: lvs[i]!,
    rv: rvs[i]!,
  }));
}

const SEPTAL_SPINE = buildSeptalSpine(18);

function spineAt(t: number): SeptalSample {
  const u = Math.min(1, Math.max(0, t));
  const x = u * (SEPTAL_SPINE.length - 1);
  const i = Math.min(SEPTAL_SPINE.length - 2, Math.floor(x));
  const f = x - i;
  const a = SEPTAL_SPINE[i]!;
  const b = SEPTAL_SPINE[i + 1]!;
  return {
    y: a.y + (b.y - a.y) * f,
    mid: lerpPt(a.mid, b.mid, f),
    lv: lerpPt(a.lv, b.lv, f),
    rv: lerpPt(a.rv, b.rv, f),
  };
}

function faceOf(p: Pt, side: "lv" | "rv"): Pt {
  return projectToSeptalFace(p, side);
}

/**
 * Sit each authored point on the septal face nearest that point.
 * The tract keeps its own course; it is not moved onto the septal midline.
 */
export function flushSeptalTract(points: Pt[], side: "lv" | "rv"): Pt[] {
  if (points.length < 2) return points;
  return points.map((p, i) => {
    if (i === 0 || i === points.length - 1) return p;
    return projectToSeptalFace(p, side);
  });
}

function septalRun(side: "lv" | "rv", t0: number, t1: number, n: number, inset0: number, inset1: number): Pt[] {
  const pts: Pt[] = [];
  const count = Math.max(3, n);
  for (let i = 0; i < count; i++) {
    const u = i / (count - 1);
    const s = spineAt(t0 + (t1 - t0) * u);
    const face = faceOf(side === "lv" ? s.lv : s.rv, side);
    pts.push(inward(face, side, inset0 + (inset1 - inset0) * u));
  }
  return pts;
}

/**
 * Terminal Purkinje leaves, walked up the chamber wall so the twigs share the
 * ventricle instead of stacking in one sector. The first point is the authored
 * takeoff, so forks still meet.
 */
export function spreadPurkinjeLeaves(
  leaves: { name: string; chamber: "lv" | "rv"; septal: boolean; start: Pt }[],
): Map<string, Pt[]> {
  const out = new Map<string, Pt[]>();
  for (const chamber of ["lv", "rv"] as const) {
    const cloud = clouds[chamber];
    const pos = cloud.positions;
    let yMin = Infinity;
    let yMax = -Infinity;
    for (let i = 0; i < cloud.count; i++) {
      const y = pos[i * 3 + 1]!;
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
    }
    const cx = cloud.centroid.x;
    const cz = cloud.centroid.z;
    const free = leaves.filter((l) => l.chamber === chamber && !l.septal);
    const septal = leaves.filter((l) => l.chamber === chamber && l.septal);
    const ordered = free
      .map((leaf) => ({
        leaf,
        ang: Math.atan2(leaf.start[2] - cz, leaf.start[0] - cx),
      }))
      .sort((a, b) => a.ang - b.ang);
    const n = ordered.length;
    for (let i = 0; i < n; i++) {
      const item = ordered[i]!;
      // Stay on the wall the twig already occupies. A full-circle target
      // sends the fiber across the cavity to the other side of the ventricle.
      const offset = n <= 1 ? 0 : (i / (n - 1) - 0.5) * 0.7;
      const targetAng = item.ang + offset;
      const height = 0.55 + 0.3 * (((i * 3) % 5) / 4);
      const targetY = Math.max(
        yMin + (yMax - yMin) * height,
        Math.min(yMax - 0.02, item.leaf.start[1] + (yMax - item.leaf.start[1]) * 0.45),
      );
      out.set(item.leaf.name, climbChamber(chamber, item.leaf.start, targetAng, targetY, cx, cz));
    }
    for (const leaf of septal) {
      const ang = Math.atan2(leaf.start[2] - cz, leaf.start[0] - cx);
      const targetY = Math.max(leaf.start[1], yMin + (yMax - yMin) * 0.78);
      out.set(leaf.name, climbChamber(chamber, leaf.start, ang, Math.min(yMax - 0.02, targetY), cx, cz));
    }
  }
  return out;
}

/** Step around the chamber and up its long axis, dropping each sample on the endocardium. */
function climbChamber(
  chamber: "lv" | "rv",
  start: Pt,
  targetAng: number,
  targetY: number,
  cx: number,
  cz: number,
): Pt[] {
  const a0 = Math.atan2(start[2] - cz, start[0] - cx);
  let dA = targetAng - a0;
  while (dA > Math.PI) dA -= Math.PI * 2;
  while (dA < -Math.PI) dA += Math.PI * 2;
  const steps = Math.max(5, Math.round(Math.abs(dA) / 0.38) + 4);
  const pts: Pt[] = [start];
  for (let i = 1; i <= steps; i++) {
    const u = i / steps;
    const e = u * u * (3 - 2 * u);
    const ang = a0 + dA * e;
    const y = start[1] + (targetY - start[1]) * e;
    const guess: Pt = [cx + Math.cos(ang) * 1.4, y, cz + Math.sin(ang) * 1.4];
    const p = onCh(chamber, guess, 0.08);
    const prev = pts[pts.length - 1]!;
    const step = distPt(p, prev);
    // A long jump is a chord through the cavity — skip it.
    if (step > 0.03 && step < 0.22) pts.push(p);
  }
  return pts.length >= 2 ? pts : [start, onCh(chamber, [cx + Math.cos(targetAng) * 1.4, targetY, cz + Math.sin(targetAng) * 1.4], 0.08)];
}

/** Three-point endocardial arc. Drops the midpoint if it would chord off the wall. */
function endoArc(chamber: Exclude<ChamberId, "septum">, a: Pt, b: Pt): Pt[] {
  const mid = lerpPt(a, b, 0.5);
  const h = nearestOnCloud(clouds[chamber], mid[0], mid[1], mid[2]);
  const m: Pt = inward([h.x, h.y, h.z], chamber, 0.1);
  if (distPt(m, a) < 0.05 || distPt(m, b) < 0.05 || distPt(m, mid) > 0.26) return [a, b];
  return [a, m, b];
}

/**
 * Seat the middle of an atrial tract on the wall and leave the ends where the
 * adjoining tracts meet. A dense nearest-wall resample snakes and opens gaps;
 * the short route through the authored points does not.
 */
export function layOnAtrialWall(points: Pt[], which: "ra" | "either"): Pt[] {
  if (points.length < 2) return points;
  const project = (p: Pt): Pt => {
    const ra = onCh("ra", p, 0.03);
    if (which === "ra") return ra;
    const la = onCh("la", p, 0.03);
    return distPt(ra, p) <= distPt(la, p) ? ra : la;
  };
  const out: Pt[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = out[out.length - 1]!;
    const next = points[i + 1]!;
    const seated = project(points[i]!);
    const direct = distPt(prev, next);
    const via = distPt(prev, seated) + distPt(seated, next);
    // Keep a wall point only when it is not a detour.
    if (via < direct * 1.25 && distPt(prev, seated) > 0.02) out.push(seated);
  }
  out.push(points[points.length - 1]!);
  return out;
}

function onCh(id: Exclude<ChamberId, "septum">, p: Pt, inset?: number): Pt {
  const h = nearestOnCloud(clouds[id], p[0], p[1], p[2]);
  const t = inset ?? (id === "ra" || id === "la" ? 0.045 : 0.1);
  return inward([h.x, h.y, h.z], id, t);
}

export type AnatomicLandmarks = {
  sa: Pt;
  saSup: Pt;
  saInf: Pt;
  av: Pt;
  hisPen: Pt;
  hisBranch: Pt;
  lbbOrigin: Pt;
  lafTip: Pt;
  lpfTip: Pt;
  lpfMid: Pt;
  septalTip: Pt;
  rbbMid: Pt;
  rbbApex: Pt;
  modBand: Pt;
  purkRTip: Pt;
  purkLAntBase: Pt;
  ctiLat: Pt;
  ctiMed: Pt;
  septSup: Pt;
  roofLat: Pt;
  antRa: Pt;
  ant2: Pt;
  midRa: Pt;
  postHigh: Pt;
  postMid: Pt;
  postIn: Pt;
  csOs: Pt;
  bachRa: Pt;
  bachMid: Pt;
  bachLa: Pt;
  lpfBottom: Pt;
  lvApex: Pt;
  lvLateral: Pt;
  lvPosterior: Pt;
  lvAnterior: Pt;
  rvApex: Pt;
  rvLateral: Pt;
  rvInferior: Pt;
  sulcus: Pt[];
  center: Pt;
};

function computeLandmarks(): AnatomicLandmarks {
  // SA node: SVC–RA junction on the RA wall (diagram: green oval at the SVC mouth).
  // y≳0.66 is the SVC lumen welded onto this mesh — stay on the orifice rim.
  const sa = inward(
    pickVertex(
      clouds.ra,
      (x, y, z) => y - 0.22 * x + 0.4 * z,
      (_x, y) => y > 0.54 && y < 0.64,
    ),
    "ra",
    0.04,
  );
  const saSup = inward(
    pickVertex(
      clouds.ra,
      (x, y, z) => y - 0.15 * x - 0.2 * z,
      (_x, y) => y > 0.58 && y < 0.65,
    ),
    "ra",
    0.04,
  );
  const sulcusYs = [0.38, 0.22, 0.06];
  const sulcus = sulcusYs.map((yt) =>
    inward(
      pickVertex(
        clouds.ra,
        (x, y, z) => -x - 0.15 * z - 1.6 * Math.abs(y - yt),
        (_x, y) => Math.abs(y - yt) < 0.08 && y < 0.52,
      ),
      "ra",
      0.04,
    ),
  );
  const saInf = sulcus[1] ?? sulcus[sulcus.length - 1]!;

  // Triangle of Koch, then a short collinear His into the basal septum.
  const av = inward(
    pickVertex(
      clouds.ra,
      (x, y, z) => x - 0.7 * z - 0.15 * Math.abs(y - 0.02),
      (_x, y) => y > -0.1 && y < 0.14,
    ),
    "ra",
    0.06,
  );
  // Short and mostly inferior (same idea as the ellipsoid His). A sideways
  // septum-seeking His is what read as a 90° kink into the bundles.
  const hisTarget = projectToSeptum([av[0] + 0.14, av[1] - 0.22, av[2] + 0.05]);
  const hisBranch = lerpPt(av, hisTarget, 0.7);
  const hisPen = lerpPt(av, hisBranch, 0.4);

  const lbbOrigin = inward(faceOf(spineAt(0.32).lv, "lv"), "lv", 0.12);
  const rbbMid = inward(faceOf(spineAt(0.55).rv, "rv"), "rv", 0.14);
  const rbbApex = inward(faceOf(spineAt(0.92).rv, "rv"), "rv", 0.16);
  const septalTip = inward(faceOf(spineAt(0.88).lv, "lv"), "lv", 0.14);

  const lafTip = onCh("lv", [0.62, -0.62, 0.42]);
  const lpfMid = onCh("lv", [0.38, -0.58, -0.18]);
  const lpfBottom = onCh("lv", [0.52, -0.9, -0.12]);
  // Distal LPF turns back toward the basal posterior wall (diagram “bend up”).
  const lpfTip = onCh("lv", [0.55, -0.34, -0.32]);

  const modBand = inward(
    pickVertex(
      clouds.rv,
      (x, _y, z) => 0.55 * z - 0.15 * x,
      (x, y, z) => y > -0.62 && y < -0.32 && z < 0.92 && x < 0.2,
    ),
    "rv",
    0.1,
  );
  const purkRTip = inward(
    pickVertex(
      clouds.rv,
      (x, _y, z) => -0.25 * x + 0.2 * z,
      (_x, y, z) => y > -0.62 && y < -0.28 && z < 0.9,
    ),
    "rv",
    0.1,
  );
  const purkLAntBase = inward(
    pickVertex(clouds.lv, (x, y, z) => x + 0.45 * z + 0.55 * y, (_x, y) => y > -0.6 && y < -0.05),
    "lv",
    0.1,
  );

  const ctiLat = inward(
    pickVertex(clouds.ra, (x, y, z) => -y - 0.4 * x + 0.08 * z, (_x, y) => y < -0.35),
    "ra",
    0.05,
  );
  const csOs = inward(
    pickVertex(
      clouds.ra,
      (x, y, z) => x - z - 0.15 * y,
      (x, y) => y < -0.12 && y > -0.65 && x > -0.5,
    ),
    "ra",
    0.05,
  );
  const ctiMed = inward(lerpPt(csOs, av, 0.45), "ra", 0.04);
  const septSup = inward(
    pickVertex(
      clouds.ra,
      (x, y, z) => y + 0.35 * x - 0.45 * z,
      (_x, y) => y > 0.18 && y < 0.5,
    ),
    "ra",
    0.04,
  );
  const roofLat = inward(lerpPt(sa, sulcus[0] ?? sa, 0.55), "ra", 0.04);
  // Internodal corridors on the RA/LA surface (textbook SA → AV / Bachmann layout).
  const antRa = onCh("ra", [-0.42, 0.5, 0.38]);
  const ant2 = onCh("ra", [-0.24, 0.18, 0.12]);
  const midRa = onCh("ra", [-0.28, 0.32, -0.08]);
  const postHigh = onCh("ra", [-0.82, 0.38, 0.02]);
  const postMid = onCh("ra", [-0.9, 0.08, -0.16]);
  const postIn = onCh("ra", [-0.38, -0.04, -0.18]);
  const bachRa = onCh("ra", [-0.5, 0.42, 0.1]);
  // Superior interatrial groove behind the aorta, where the RA and LA walls meet
  const bachMid: Pt = [-0.2707, 0.3486, -0.1639];
  const bachLa = onCh("la", [0.42, 0.5, -0.12]);

  const lvApex = inward(pickVertex(clouds.lv, (_x, y) => -y), "lv", 0.12);
  const lvLateral = inward(
    pickVertex(clouds.lv, (x) => x, (_x, y) => y > -0.95 && y < -0.35),
    "lv",
    0.12,
  );
  const lvPosterior = inward(
    pickVertex(clouds.lv, (_x, _y, z) => -z, (_x, y) => y > -0.85 && y < -0.2),
    "lv",
    0.12,
  );
  const lvAnterior = inward(
    pickVertex(clouds.lv, (_x, _y, z) => z, (_x, y) => y > -0.9 && y < -0.35),
    "lv",
    0.12,
  );
  const rvApex = inward(pickVertex(clouds.rv, (_x, y) => -y), "rv", 0.12);
  const rvLateral = inward(
    pickVertex(clouds.rv, (x) => -x, (_x, y) => y > -0.9 && y < -0.3),
    "rv",
    0.1,
  );
  const rvInferior = inward(
    pickVertex(clouds.rv, (x, y) => -y - 0.2 * x, (_x, y, z) => y < -0.7 && z < 0.7),
    "rv",
    0.1,
  );

  const c = new THREE.Vector3();
  for (const id of CHAMBER_IDS) c.add(clouds[id].centroid);
  c.multiplyScalar(1 / CHAMBER_IDS.length);

  return {
    sa,
    saSup,
    saInf,
    av,
    hisPen,
    hisBranch,
    lbbOrigin,
    lafTip,
    lpfTip,
    lpfMid,
    lpfBottom,
    septalTip,
    rbbMid,
    rbbApex,
    modBand,
    purkRTip,
    purkLAntBase,
    ctiLat,
    ctiMed,
    septSup,
    roofLat,
    antRa,
    ant2,
    midRa,
    postHigh,
    postMid,
    postIn,
    csOs,
    bachRa,
    bachMid,
    bachLa,
    lvApex,
    lvLateral,
    lvPosterior,
    lvAnterior,
    rvApex,
    rvLateral,
    rvInferior,
    sulcus,
    center: [c.x, c.y, c.z],
  };
}

export const ANATOMIC_LANDMARKS = computeLandmarks();

/** Fibrous AV plane: origin on the annulus, normal toward the ventricular apex. */
export type FibrousAvPlane = {
  origin: THREE.Vector3;
  normal: THREE.Vector3;
  hisGap: THREE.Vector3;
  hisGapR: number;
  radius: number;
  /** Teaching dipole origin — ventricular mass, just apical of the valves. */
  center: THREE.Vector3;
};

function xyzOf(
  p: THREE.Vector3 | [number, number, number],
): [number, number, number] {
  return Array.isArray(p) ? [p[0]!, p[1]!, p[2]!] : [p.x, p.y, p.z];
}

export function avSignedDistance(
  plane: FibrousAvPlane,
  p: THREE.Vector3 | [number, number, number],
): number {
  const [x, y, z] = xyzOf(p);
  return (
    (x - plane.origin.x) * plane.normal.x +
    (y - plane.origin.y) * plane.normal.y +
    (z - plane.origin.z) * plane.normal.z
  );
}

export function avNearHis(
  plane: FibrousAvPlane,
  p: THREE.Vector3 | [number, number, number],
  r: number = plane.hisGapR,
): boolean {
  const [x, y, z] = xyzOf(p);
  const dx = x - plane.hisGap.x;
  const dy = y - plane.hisGap.y;
  const dz = z - plane.hisGap.z;
  return dx * dx + dy * dy + dz * dz <= r * r;
}

/** Flatten a direction onto the fibrous plane unless it is allowed His-gap current. */
export function clampDirToFibrousPlane(
  plane: FibrousAvPlane,
  pos: THREE.Vector3,
  dir: THREE.Vector3,
  anterograde = true,
): THREE.Vector3 {
  if (!anterograde || dir.lengthSq() < 1e-10) return dir;
  const n = plane.normal;
  const along = dir.dot(n);
  if (Math.abs(along) <= 1e-8) return dir;
  const side = avSignedDistance(plane, pos);
  const t = -side / along;
  if (t > 0.02 && t < 0.55) {
    const hitX = pos.x + dir.x * t;
    const hitY = pos.y + dir.y * t;
    const hitZ = pos.z + dir.z * t;
    const inGap = avNearHis(plane, [hitX, hitY, hitZ], plane.hisGapR * 1.15);
    const atriumToVent = side < 0 && along > 0;
    const ventTowardPlane = side > 0.005 && along < 0 && !avNearHis(plane, pos, plane.hisGapR * 2);
    if (ventTowardPlane) {
      /* keep dir — length clipping stops the arrow on the plane */
    } else if (!(atriumToVent && inGap)) {
      dir.addScaledVector(n, -along);
      if (dir.lengthSq() < 1e-10) dir.copy(n).multiplyScalar(side > 0 ? 1 : -1);
      else dir.normalize();
    }
  }
  if (side >= -0.02 && dir.dot(n) < -0.08 && avNearHis(plane, pos, plane.hisGapR * 2.2)) {
    const d = dir.dot(n);
    if (d < 0) dir.addScaledVector(n, -d);
    if (dir.lengthSq() < 1e-10) dir.copy(n);
    else dir.normalize();
  }
  return dir;
}

export function clipLenAtFibrousPlane(
  plane: FibrousAvPlane,
  pos: THREE.Vector3,
  dir: THREE.Vector3,
  len: number,
): number {
  if (len < 1e-4 || dir.lengthSq() < 1e-10) return len;
  const along = dir.dot(plane.normal);
  if (Math.abs(along) < 1e-6) return len;
  const t = -avSignedDistance(plane, pos) / along;
  if (t <= 0.012 || t >= len) return len;
  const hitX = pos.x + dir.x * t;
  const hitY = pos.y + dir.y * t;
  const hitZ = pos.z + dir.z * t;
  if (avNearHis(plane, [hitX, hitY, hitZ], plane.hisGapR * 1.2)) return len;
  return Math.max(0.016, t * 0.92);
}

function collectAvGroove(vent: ChamberCloud, atr: ChamberCloud, thr = 0.22): THREE.Vector3[] {
  const pts: THREE.Vector3[] = [];
  const step = Math.max(1, Math.floor(vent.count / 120));
  const thr2 = thr * thr;
  for (let i = 0; i < vent.count; i += step) {
    const x = vent.positions[i * 3]!;
    const y = vent.positions[i * 3 + 1]!;
    const z = vent.positions[i * 3 + 2]!;
    const h = nearestOnCloud(atr, x, y, z);
    if (h.d2 < thr2) {
      pts.push(new THREE.Vector3((x + h.x) * 0.5, (y + h.y) * 0.5, (z + h.z) * 0.5));
    }
  }
  return pts;
}

function smallestCovEigen(
  pts: THREE.Vector3[],
  origin: THREE.Vector3,
  guess: THREE.Vector3,
): THREE.Vector3 {
  let cxx = 0;
  let cxy = 0;
  let cxz = 0;
  let cyy = 0;
  let cyz = 0;
  let czz = 0;
  for (const p of pts) {
    const dx = p.x - origin.x;
    const dy = p.y - origin.y;
    const dz = p.z - origin.z;
    cxx += dx * dx;
    cxy += dx * dy;
    cxz += dx * dz;
    cyy += dy * dy;
    cyz += dy * dz;
    czz += dz * dz;
  }
  const tr = cxx + cyy + czz;
  const n = guess.clone().normalize();
  for (let k = 0; k < 24; k++) {
    const mx = (tr - cxx) * n.x - cxy * n.y - cxz * n.z;
    const my = -cxy * n.x + (tr - cyy) * n.y - cyz * n.z;
    const mz = -cxz * n.x - cyz * n.y + (tr - czz) * n.z;
    n.set(mx, my, mz);
    if (n.lengthSq() < 1e-12) n.copy(guess);
    else n.normalize();
  }
  if (n.dot(guess) < 0) n.negate();
  return n;
}

let cachedAvPlane: FibrousAvPlane | null = null;

/**
 * Mitral + tricuspid annulus from the BodyParts3D chambers.
 * Normal points toward the apex (left / inferior / anterior).
 * The plane is shifted to pass through the His penetration (true fibrous hole).
 */
export function anatomicAvPlane(): FibrousAvPlane {
  if (cachedAvPlane) return cachedAvPlane;
  const groove = [
    ...collectAvGroove(clouds.lv, clouds.la),
    ...collectAvGroove(clouds.la, clouds.lv),
    ...collectAvGroove(clouds.rv, clouds.ra),
    ...collectAvGroove(clouds.ra, clouds.rv),
  ];
  const vent = clouds.lv.centroid.clone().add(clouds.rv.centroid).multiplyScalar(0.5);
  const atr = clouds.la.centroid.clone().add(clouds.ra.centroid).multiplyScalar(0.5);
  const guess = vent.clone().sub(atr);
  if (guess.lengthSq() < 1e-8) guess.set(0.64, -0.52, 0.56);
  else guess.normalize();
  const apex = new THREE.Vector3(...ANATOMIC_LANDMARKS.lvApex);
  const origin = new THREE.Vector3();
  if (groove.length) {
    for (const p of groove) origin.add(p);
    origin.multiplyScalar(1 / groove.length);
  } else {
    origin.copy(atr).lerp(vent, 0.42);
  }
  if (apex.clone().sub(origin).dot(guess) < 0) guess.negate();
  const normal = groove.length >= 12 ? smallestCovEigen(groove, origin, guess) : guess;
  if (apex.clone().sub(origin).dot(normal) < 0) normal.negate();

  const hisPen = new THREE.Vector3(...ANATOMIC_LANDMARKS.hisPen);
  // Slide the plane so it contains the His piercing — the anatomic fibrous hole.
  origin.addScaledVector(normal, hisPen.clone().sub(origin).dot(normal));
  const hisGap = hisPen.clone();
  hisGap.addScaledVector(normal, -hisPen.clone().sub(origin).dot(normal));

  let radius = 0.62;
  if (groove.length) {
    let acc = 0;
    for (const p of groove) {
      const d = p.clone().sub(origin);
      d.addScaledVector(normal, -d.dot(normal));
      acc += d.length();
    }
    radius = Math.max(0.48, Math.min(0.92, (acc / groove.length) * 1.12));
  }
  const center = origin.clone().lerp(vent, 0.55);
  cachedAvPlane = { origin, normal, hisGap, hisGapR: 0.16, radius, center };
  return cachedAvPlane;
}

function unit(a: Pt, b: Pt): Pt {
  const d = distPt(a, b) || 1;
  return [(b[0] - a[0]) / d, (b[1] - a[1]) / d, (b[2] - a[2]) / d];
}

function cross(a: Pt, b: Pt): Pt {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function anatomicAvnrtLimb(side: number, steps: number): Pt[] {
  const A = ANATOMIC_LANDMARKS;
  const C = A.av;
  const U = unit(C, A.hisPen);
  const R = Math.min(0.09, distPt(C, A.hisPen) * 0.55);
  let ref: Pt = [0, 0, 1];
  if (Math.abs(U[0] * ref[0] + U[1] * ref[1] + U[2] * ref[2]) > 0.85) ref = [1, 0, 0];
  const N = unit([0, 0, 0], cross(U, ref));
  const V = unit([0, 0, 0], cross(N, U));
  const pts: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = Math.PI + (i / steps) * Math.PI;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    pts.push([
      C[0] + R * (cos * U[0] + side * sin * V[0]),
      C[1] + R * (cos * U[1] + side * sin * V[1]),
      C[2] + R * (cos * U[2] + side * sin * V[2]),
    ]);
  }
  pts[0] = [C[0] - U[0] * R, C[1] - U[1] * R, C[2] - U[2] * R];
  pts[pts.length - 1] = [...A.hisPen];
  return pts;
}

function avGroove(side: "left" | "right"): Pt {
  if (side === "left") {
    const lv = nearestOnCloud(clouds.lv, 0.72, 0.02, 0.08);
    const la = nearestOnCloud(clouds.la, 0.72, 0.08, -0.05);
    return [(lv.x + la.x) * 0.5, (lv.y + la.y) * 0.5, (lv.z + la.z) * 0.5];
  }
  const rv = nearestOnCloud(clouds.rv, -0.55, -0.12, 0.55);
  const ra = nearestOnCloud(clouds.ra, -0.6, -0.05, 0.45);
  return [(rv.x + ra.x) * 0.5, (rv.y + ra.y) * 0.5, (rv.z + ra.z) * 0.5];
}

/** Atrial end of a Kent bundle — on the mitral / tricuspid groove. */
export function anatomicKentAtrialInsert(side: "left" | "right"): Pt {
  return avGroove(side);
}

let focusSites: Record<string, Pt> | null = null;

function buildFocusSites(): Record<string, Pt> {
  const A = ANATOMIC_LANDMARKS;
  const rvot = inward(
    pickVertex(clouds.rv, (x, y, z) => y + 0.25 * x + 0.1 * z),
    "rv",
    0.2,
  );
  const lvInfero = inward(
    pickVertex(clouds.lv, (_x, y, z) => -z + 0.4 * y, (_x, y) => y > -0.5 && y < -0.1),
    "lv",
    0.1,
  );
  const rvSeptal = inward(faceOf(spineAt(0.5).rv, "rv"), "rv", 0.1);
  const lvSeptal = inward(faceOf(spineAt(0.55).lv, "lv"), "lv", 0.1);
  const raAppendage = inward(
    pickVertex(clouds.ra, (x, y, z) => z + 0.35 * y + 0.1 * x, (_x, y) => y < 0.5),
    "ra",
    0.06,
  );
  return {
    // Ectopy sites
    rvFreeWall: A.rvLateral,
    rvot,
    rvApex: A.rvApex,
    lvFreeWall: onCh("lv", lerpPt(A.lvLateral, A.lvAnterior, 0.35)),
    lvApex: A.lvApex,
    lvInfero,
    lvLateral: A.lvLateral,
    lvSeptal,
    raHigh: onCh("ra", lerpPt(A.sa, A.roofLat, 0.5)),
    raLateral: A.sulcus[1] ?? A.saInf,
    raLow: A.ctiLat,
    csOstium: A.csOs,
    la: inward(pickVertex(clouds.la, (x, y) => x + 0.2 * y), "la", 0.06),
    // Pulmonary-vein ostia (AFib driver)
    lspv: inward(pickVertex(clouds.la, (x, y, z) => x + y - z), "la", 0.06),
    lipv: inward(pickVertex(clouds.la, (x, y, z) => x - 0.6 * y - z), "la", 0.06),
    rspv: inward(pickVertex(clouds.la, (x, y, z) => -x + y - z), "la", 0.06),
    ripv: inward(pickVertex(clouds.la, (x, y, z) => -x - 0.6 * y - z), "la", 0.06),
    // Device lead tips
    ra: raAppendage,
    rvSeptal,
    rvOt: rvot,
    his: lerpPt(A.hisPen, A.hisBranch, 0.5),
    lbap: A.lbbOrigin,
    lvCs: onCh("lv", lerpPt(A.lvLateral, lvInfero, 0.55)),
  };
}

/**
 * Where a named pacing / ectopy site sits on the anatomic heart. The teaching sites
 * are authored for the simplified model, whose coordinates do not line up with the
 * real chambers, so they are re-seated here by name.
 */
export function anatomicFocusPosition(
  label: string | undefined,
  tissue: "atrial" | "ventricular",
  fallback: Pt,
): Pt {
  focusSites ??= buildFocusSites();
  const hit = label ? focusSites[label] : undefined;
  if (hit) return hit;
  // Unknown site: nearest wall of the right tissue
  let best: Pt = fallback;
  let bestD = Infinity;
  for (const id of tissue === "atrial" ? (["la", "ra"] as const) : (["lv", "rv"] as const)) {
    const h = nearestOnCloud(clouds[id], fallback[0], fallback[1], fallback[2]);
    if (h.d2 < bestD) {
      bestD = h.d2;
      best = inward([h.x, h.y, h.z], id, 0.08);
    }
  }
  return best;
}

/**
 * Authored anatomic polylines for each teaching tract.
 * His–Purkinje follows the septal spine then endocardial geodesics — never warp+snap.
 */
export function anatomicTractPoints(name: string): Pt[] | null {
  const A = ANATOMIC_LANDMARKS;
  switch (name) {
    case "Anterior internodal tract":
      return [A.sa, A.antRa, A.ant2, A.av];
    case "Bachmann bundle":
      return [A.sa, A.bachRa, A.bachMid, A.bachLa];
    case "Middle internodal tract":
      return [A.sa, A.midRa, A.av];
    case "Posterior internodal (Thorel)":
      return [A.sa, A.postHigh, A.postMid, A.postIn, A.av];
    case "SA node extension (sulcus)":
      return [A.saSup, A.sa, A.postHigh];
    case "Cavotricuspid isthmus":
      return [A.ctiLat, A.ctiMed];
    case "Septal ascending limb":
      return [A.ctiMed, A.midRa, A.septSup];
    case "RA roof":
      return [A.septSup, A.sa, A.roofLat];
    case "Crista terminalis (descending)":
      return [A.roofLat, A.sa, ...A.sulcus, A.ctiLat];
    case "Slow pathway (AVN loop)":
      return anatomicAvnrtLimb(-1, 16);
    case "Fast pathway (AVN loop)":
      return anatomicAvnrtLimb(1, 16);
    case "Penetrating His bundle":
      return [A.av, A.hisPen];
    case "Branching His bundle":
      return [A.hisPen, A.hisBranch];
    case "Right bundle branch":
      return [A.hisBranch, ...septalRun("rv", 0.28, 0.94, 8, 0.08, 0.16)];
    case "Moderator band":
      return endoArc("rv", A.rbbApex, A.modBand);
    case "Left bundle (cascade)":
      return [A.hisBranch, ...septalRun("lv", 0.26, 0.36, 3, 0.1, 0.12)];
    case "Left septal fascicle":
      return septalRun("lv", 0.36, 0.9, 6, 0.1, 0.14);
    case "Left anterior fascicle":
      return [A.lbbOrigin, onCh("lv", [0.42, -0.55, 0.22]), A.lafTip];
    case "Left posterior fascicle":
      return [A.lbbOrigin, A.lpfMid, A.lpfBottom, A.lpfTip];
    case "RV free wall Purkinje · superior":
      return endoArc("rv", A.modBand, A.purkRTip);
    case "RV free wall Purkinje · mid":
      return endoArc("rv", A.modBand, lerpPt(A.modBand, A.rvLateral, 0.4));
    case "RV free wall Purkinje · inferior":
      return endoArc("rv", A.rbbApex, lerpPt(A.rbbApex, A.rvInferior, 0.45));
    case "RV apical Purkinje":
      return endoArc("rv", A.rbbApex, lerpPt(A.rbbApex, A.rvApex, 0.5));
    case "RV septal Purkinje":
      return [A.rbbMid, A.rbbApex];
    case "LV anterior Purkinje · apex":
      return endoArc("lv", A.lafTip, lerpPt(A.lafTip, A.lvApex, 0.55));
    case "LV anterior Purkinje · lateral":
      return endoArc("lv", A.lafTip, lerpPt(A.lafTip, A.lvLateral, 0.45));
    case "LV anterolateral Purkinje · base":
      return endoArc("lv", A.lafTip, A.purkLAntBase);
    case "LV inferior Purkinje · apex":
      return endoArc("lv", A.lpfBottom, lerpPt(A.lpfBottom, A.lvApex, 0.55));
    case "LV lateral Purkinje · mid wall":
      return endoArc("lv", A.lpfTip, lerpPt(A.lpfTip, A.lvLateral, 0.35));
    case "LV posterolateral Purkinje":
      return endoArc("lv", A.lpfTip, lerpPt(A.lpfTip, A.lvPosterior, 0.4));
    case "LV posterior Purkinje · base": {
      const basalPost = inward(
        pickVertex(clouds.lv, (_x, y, z) => -z + 0.4 * y, (_x, y) => y > -0.5 && y < -0.1),
        "lv",
        0.1,
      );
      return endoArc("lv", A.lpfTip, basalPost);
    }
    case "LV septal Purkinje":
      return [A.septalTip, inward(faceOf(spineAt(0.88).lv, "lv"), "lv", 0.16)];
    case "Kent bundle (left lateral)":
      return [A.av, avGroove("left"), A.purkLAntBase];
    case "Kent bundle (right lateral)":
      return [A.av, avGroove("right"), A.purkRTip];
    default:
      return null;
  }
}

/** Nearest endocardial sample on any chamber, inset slightly so tracts sit inside the wall. */
export function nearestHeartSurface(p: Pt, inset = 0.08): Pt {
  let bestId: Exclude<ChamberId, "septum"> = "lv";
  let bestD2 = Infinity;
  let bx = p[0];
  let by = p[1];
  let bz = p[2];
  for (const id of CHAMBER_IDS) {
    const h = nearestOnCloud(clouds[id], p[0], p[1], p[2]);
    if (h.d2 < bestD2) {
      bestD2 = h.d2;
      bestId = id;
      bx = h.x;
      by = h.y;
      bz = h.z;
    }
  }
  return inward([bx, by, bz], bestId, inset);
}

/**
 * Mean activation vector for a beat that starts at `p`: from the site toward the
 * mass of the tissue it captures. Returned in EKG hexaxial terms
 * (+x leftward, +y inferior, +z anterior), unit length.
 */
export function anatomicActivationAxis(p: Pt, tissue: "atrial" | "ventricular"): { x: number; y: number; z: number } {
  // LV mass dominates the ventricular dipole; the atria are closer to equal.
  const [a, b, wa] = tissue === "ventricular" ? (["lv", "rv", 0.7] as const) : (["la", "ra", 0.5] as const);
  const ca = clouds[a].centroid;
  const cb = clouds[b].centroid;
  const cx = ca.x * wa + cb.x * (1 - wa) - p[0];
  const cy = ca.y * wa + cb.y * (1 - wa) - p[1];
  const cz = ca.z * wa + cb.z * (1 - wa) - p[2];
  const m = Math.hypot(cx, cy, cz) || 1;
  return { x: cx / m, y: -cy / m, z: cz / m };
}

const cloudNormalCache = new Map<string, Float32Array>();

/** Area-weighted vertex normals of a chamber mesh, oriented out of the chamber. */
function cloudNormals(cloud: ChamberCloud): Float32Array {
  const hit = cloudNormalCache.get(cloud.id);
  if (hit) return hit;
  const pos = cloud.positions;
  const idx = parts.find((p) => p.id === cloud.id)?.indices ?? [];
  const out = new Float32Array(cloud.count * 3);
  // Signed volume tells us the winding without trusting a centroid ray
  // (the RV is a crescent — its centroid is not reliably inside the cavity).
  let vol = 0;
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const a = idx[t]! * 3;
    const b = idx[t + 1]! * 3;
    const c = idx[t + 2]! * 3;
    const ax = pos[a]!;
    const ay = pos[a + 1]!;
    const az = pos[a + 2]!;
    const bx = pos[b]!;
    const by = pos[b + 1]!;
    const bz = pos[b + 2]!;
    const cx = pos[c]!;
    const cy = pos[c + 1]!;
    const cz = pos[c + 2]!;
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    for (const v of [a, b, c]) {
      out[v] += nx;
      out[v + 1] += ny;
      out[v + 2] += nz;
    }
  }
  const sign = vol < 0 ? -1 : 1;
  for (let i = 0; i < cloud.count; i++) {
    const x = out[i * 3]!;
    const y = out[i * 3 + 1]!;
    const z = out[i * 3 + 2]!;
    const l = Math.hypot(x, y, z);
    if (l < 1e-12) {
      // Unreferenced vertex — fall back to the centroid ray
      const rx = pos[i * 3]! - cloud.centroid.x;
      const ry = pos[i * 3 + 1]! - cloud.centroid.y;
      const rz = pos[i * 3 + 2]! - cloud.centroid.z;
      const rl = Math.hypot(rx, ry, rz) || 1;
      out[i * 3] = rx / rl;
      out[i * 3 + 1] = ry / rl;
      out[i * 3 + 2] = rz / rl;
      continue;
    }
    out[i * 3] = (sign * x) / l;
    out[i * 3 + 1] = (sign * y) / l;
    out[i * 3 + 2] = (sign * z) / l;
  }
  cloudNormalCache.set(cloud.id, out);
  return out;
}

/** Wall normal near a surface point, averaged over a small patch so it is not facet-noisy. */
function wallNormal(cloud: ChamberCloud, x: number, y: number, z: number, radius = 0.16): THREE.Vector3 {
  const nrm = cloudNormals(cloud);
  const pos = cloud.positions;
  const r2 = radius * radius;
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < cloud.count; i++) {
    const dx = pos[i * 3]! - x;
    const dy = pos[i * 3 + 1]! - y;
    const dz = pos[i * 3 + 2]! - z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > r2 * 4) continue;
    const w = Math.exp(-d2 / (2 * r2 * 0.36));
    sx += nrm[i * 3]! * w;
    sy += nrm[i * 3 + 1]! * w;
    sz += nrm[i * 3 + 2]! * w;
  }
  const out = new THREE.Vector3(sx, sy, sz);
  if (out.lengthSq() < 1e-10) out.set(x - cloud.centroid.x, y - cloud.centroid.y, z - cloud.centroid.z);
  if (out.lengthSq() < 1e-10) out.set(0, 1, 0);
  return out.normalize();
}

export type AnatomicChamber = Exclude<ChamberId, "septum">;

export type AnatomicProbe = {
  /** Nearest chamber wall */
  chamber: AnatomicChamber;
  /** Distance to that wall */
  dist: number;
  /** Wall normal there, pointing out of the chamber (endocardium → epicardium) */
  outward: THREE.Vector3;
  /** Lies in the LV–RV contact band (interventricular septum) */
  septal: boolean;
  /** Across the septum, LV side → RV side */
  leftToRight: THREE.Vector3;
  dLv: number;
  dRv: number;
};

/** Septum = the LV wall that lies this close to the RV (the two meshes share that surface). */
const SEPTAL_GAP = 0.11;

/** Which wall a point belongs to, and the local transmural / trans-septal axes. */
export function anatomicProbe(p: THREE.Vector3 | [number, number, number]): AnatomicProbe {
  const [x, y, z] = xyzOf(p);
  let chamber: AnatomicChamber = "lv";
  let best = Infinity;
  let hit = { x, y, z };
  const d: Record<AnatomicChamber, number> = { lv: 0, rv: 0, la: 0, ra: 0 };
  const hits = {} as Record<AnatomicChamber, { x: number; y: number; z: number }>;
  for (const id of CHAMBER_IDS) {
    const h = nearestOnCloud(clouds[id], x, y, z);
    d[id] = Math.sqrt(h.d2);
    hits[id] = h;
    if (h.d2 < best) {
      best = h.d2;
      chamber = id;
      hit = h;
    }
  }
  const outward = wallNormal(clouds[chamber], hit.x, hit.y, hit.z);
  // Septal axis from the two facing walls (not from this point, which may sit on either)
  const lvFace = hits.lv;
  const rvFace = nearestOnCloud(clouds.rv, lvFace.x, lvFace.y, lvFace.z);
  const gap = Math.sqrt(rvFace.d2);
  const leftToRight = new THREE.Vector3(rvFace.x - lvFace.x, rvFace.y - lvFace.y, rvFace.z - lvFace.z);
  if (leftToRight.lengthSq() < 1e-10) leftToRight.copy(clouds.rv.centroid).sub(clouds.lv.centroid);
  leftToRight.normalize();
  const ventricular = chamber === "lv" || chamber === "rv";
  const septal = ventricular && gap < SEPTAL_GAP && d.lv < 0.22;
  return { chamber, dist: Math.sqrt(best), outward, septal, leftToRight, dLv: d.lv, dRv: d.rv };
}

/** Outward axis of the ventricular wall nearest a point (endocardium → epicardium). */
export function ventricularWallNormal(p: Pt): Pt {
  const lv = nearestOnCloud(clouds.lv, p[0], p[1], p[2]);
  const rv = nearestOnCloud(clouds.rv, p[0], p[1], p[2]);
  const n =
    lv.d2 <= rv.d2
      ? wallNormal(clouds.lv, lv.x, lv.y, lv.z)
      : wallNormal(clouds.rv, rv.x, rv.y, rv.z);
  return [n.x, n.y, n.z];
}

let cachedAxes: {
  base: THREE.Vector3;
  long: THREE.Vector3;
  len: number;
  ant: THREE.Vector3;
} | null = null;

/** LV long axis (base → apex) and the anterior direction perpendicular to it. */
function ventricularAxes() {
  if (cachedAxes) return cachedAxes;
  const apex = new THREE.Vector3(...ANATOMIC_LANDMARKS.lvApex);
  const long = apex.clone().sub(clouds.lv.centroid).normalize();
  // Base = the most basal LV wall along that axis (robust to a few stray vertices)
  const along: number[] = [];
  const lv = clouds.lv;
  for (let i = 0; i < lv.count; i++) {
    along.push(
      (apex.x - lv.positions[i * 3]!) * long.x +
        (apex.y - lv.positions[i * 3 + 1]!) * long.y +
        (apex.z - lv.positions[i * 3 + 2]!) * long.z,
    );
  }
  along.sort((a, b) => a - b);
  const len = along[Math.floor(along.length * 0.97)] || 1;
  const base = apex.clone().addScaledVector(long, -len);
  const ant = new THREE.Vector3(0, 0, 1);
  ant.addScaledVector(long, -ant.dot(long));
  if (ant.lengthSq() < 1e-8) ant.set(0, 1, 0);
  ant.normalize();
  cachedAxes = { base, long, len, ant };
  return cachedAxes;
}

/**
 * Chamber-relative coordinates for the anatomic heart, laid out like the simplified
 * model's frame so shared chamber logic (bundle-branch territories, fascicles, colour
 * locks) reads the same in both:
 *   x  > 0 LV free wall, < 0 RV free wall, ≈ 0 septum
 *   y  ≈ 0 at the AV groove, ≈ −1.3 at the apex, > 0 in the atria
 *   z  > 0 anterior LV wall, < 0 posterior / inferior LV wall
 */
export function anatomicCanonical(
  p: THREE.Vector3 | [number, number, number],
  out = new THREE.Vector3(),
): THREE.Vector3 {
  const [x, y, z] = xyzOf(p);
  const dL = Math.sqrt(nearestOnCloud(clouds.lv, x, y, z).d2);
  const dR = Math.sqrt(nearestOnCloud(clouds.rv, x, y, z).d2);
  const lat = dR - dL;
  const ax = ventricularAxes();
  const rx = x - ax.base.x;
  const ry = y - ax.base.y;
  const rz = z - ax.base.z;
  const frac = (rx * ax.long.x + ry * ax.long.y + rz * ax.long.z) / ax.len;
  const c = clouds.lv.centroid;
  const cz = (x - c.x) * ax.ant.x + (y - c.y) * ax.ant.y + (z - c.z) * ax.ant.z;
  return out.set(lat >= 0 ? lat : lat * 1.6, 0.04 - Math.max(-0.6, Math.min(1.1, frac)) * 1.34, cz);
}

/**
 * > 0 on ventricular myocardium, < 0 on atrial — the AV groove itself, with no plane.
 * Used only to decide which side of the fibrous skeleton a moving impulse is on.
 */
export function anatomicAvSide(p: THREE.Vector3 | [number, number, number]): number {
  const [x, y, z] = xyzOf(p);
  const dV = Math.sqrt(
    Math.min(nearestOnCloud(clouds.lv, x, y, z).d2, nearestOnCloud(clouds.rv, x, y, z).d2),
  );
  const dA = Math.sqrt(
    Math.min(nearestOnCloud(clouds.la, x, y, z).d2, nearestOnCloud(clouds.ra, x, y, z).d2),
  );
  return dA - dV;
}

export type AnatomicFieldSeed = {
  x: number;
  y: number;
  z: number;
  chamber: AnatomicChamber;
  atrial: boolean;
  /** LV wall that faces the RV — the interventricular septum */
  septal: boolean;
  /** Transmural axis: out of the chamber; for septal seeds this is LV side → RV side */
  nx: number;
  ny: number;
  nz: number;
};

function distToCloud(cloud: ChamberCloud, x: number, y: number, z: number): number {
  return Math.sqrt(nearestOnCloud(cloud, x, y, z).d2);
}

/**
 * Regular 3D lattice through the myocardium. A point is kept only when it lies
 * in a chamber wall (or the septum between LV and RV), never in a cavity.
 * Each kept point is one independent muscle cell for the vector field.
 */
export function anatomicFieldSeeds(): AnatomicFieldSeed[] {
  const STEP = 0.1;
  const THICK: Record<AnatomicChamber, number> = { lv: 0.12, rv: 0.06, la: 0.038, ra: 0.038 };
  const CELL = 0.14;
  const buckets = new Map<string, Map<string, number[]>>();
  const bucketOf = (cloud: ChamberCloud) => {
    let hit = buckets.get(cloud.id);
    if (hit) return hit;
    hit = new Map();
    const pos = cloud.positions;
    for (let i = 0; i < cloud.count; i++) {
      const key = `${Math.floor(pos[i * 3]! / CELL)},${Math.floor(pos[i * 3 + 1]! / CELL)},${Math.floor(pos[i * 3 + 2]! / CELL)}`;
      const list = hit.get(key);
      if (list) list.push(i);
      else hit.set(key, [i]);
    }
    buckets.set(cloud.id, hit);
    return hit;
  };
  const nearest = (cloud: ChamberCloud, x: number, y: number, z: number) => {
    const map = bucketOf(cloud);
    const ix = Math.floor(x / CELL);
    const iy = Math.floor(y / CELL);
    const iz = Math.floor(z / CELL);
    let best = Infinity;
    let bx = x;
    let by = y;
    let bz = z;
    const pos = cloud.positions;
    const scan = (r: number) => {
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          for (let dz = -r; dz <= r; dz++) {
            const list = map.get(`${ix + dx},${iy + dy},${iz + dz}`);
            if (!list) continue;
            for (const i of list) {
              const px = pos[i * 3]!;
              const py = pos[i * 3 + 1]!;
              const pz = pos[i * 3 + 2]!;
              const d = (px - x) ** 2 + (py - y) ** 2 + (pz - z) ** 2;
              if (d < best) {
                best = d;
                bx = px;
                by = py;
                bz = pz;
              }
            }
          }
        }
      }
    };
    scan(1);
    if (best > CELL * CELL) scan(2);
    return { x: bx, y: by, z: bz, d2: best };
  };

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const id of CHAMBER_IDS) {
    const pos = clouds[id].positions;
    for (let i = 0; i < pos.length; i += 3) {
      minX = Math.min(minX, pos[i]!);
      minY = Math.min(minY, pos[i + 1]!);
      minZ = Math.min(minZ, pos[i + 2]!);
      maxX = Math.max(maxX, pos[i]!);
      maxY = Math.max(maxY, pos[i + 1]!);
      maxZ = Math.max(maxZ, pos[i + 2]!);
    }
  }

  const out: AnatomicFieldSeed[] = [];
  const x0 = Math.floor(minX / STEP) * STEP;
  const y0 = Math.floor(minY / STEP) * STEP;
  const z0 = Math.floor(minZ / STEP) * STEP;
  for (let x = x0; x <= maxX; x += STEP) {
    for (let y = y0; y <= maxY; y += STEP) {
      for (let z = z0; z <= maxZ; z += STEP) {
        let chamber: AnatomicChamber = "lv";
        let best = Infinity;
        let hx = x;
        let hy = y;
        let hz = z;
        for (const id of CHAMBER_IDS) {
          const h = nearest(clouds[id], x, y, z);
          if (h.d2 < best) {
            best = h.d2;
            chamber = id;
            hx = h.x;
            hy = h.y;
            hz = h.z;
          }
        }
        const n = wallNormal(clouds[chamber], hx, hy, hz);
        const vx = x - hx;
        const vy = y - hy;
        const vz = z - hz;
        const signed = vx * n.x + vy * n.y + vz * n.z;
        const dist = Math.sqrt(best);
        const thick = THICK[chamber];
        // The septum is the muscle between the two ventricular meshes, which sits
        // just outside both of them. Everywhere else, outside the shell or deeper
        // than the wall is not myocardium.
        let betweenVentricles = false;
        if ((chamber === "lv" || chamber === "rv") && signed > 0.02 && dist < SEPTAL_GAP) {
          const other = nearest(clouds[chamber === "lv" ? "rv" : "lv"], x, y, z);
          betweenVentricles = Math.sqrt(other.d2) < SEPTAL_GAP;
        }
        if (!betweenVentricles && (signed > 0.02 || signed < -thick || dist > thick + 0.02)) continue;
        const atrial = chamber === "la" || chamber === "ra";
        if (atrial) {
          // SVC / IVC stubs are veins welded onto the RA mesh — not atrial muscle.
          if (chamber === "ra" && isRaCavalStub(hx, hy, hz)) continue;
          if (Math.min(distToCloud(clouds.lv, x, y, z), distToCloud(clouds.rv, x, y, z)) < 0.07) continue;
        } else {
          if (Math.min(distToCloud(clouds.la, x, y, z), distToCloud(clouds.ra, x, y, z)) < 0.07) continue;
          // Keep activation off the pulmonary trunk / aorta (and the welded mouths).
          if (isNearGreatVessel(hx, hy, hz) || isNearGreatVessel(x, y, z)) continue;
        }
        const otherId = chamber === "lv" ? "rv" : chamber === "rv" ? "lv" : null;
        const gap = otherId ? distToCloud(clouds[otherId], x, y, z) : Infinity;
        // RV side of the shared septum is the same muscle as the LV side.
        if (chamber === "rv" && gap < SEPTAL_GAP && dist < 0.08) continue;
        const septal = betweenVentricles || (chamber === "lv" && gap < SEPTAL_GAP && dist < 0.1);
        let nx = n.x;
        let ny = n.y;
        let nz = n.z;
        if (septal && otherId) {
          const o = nearest(clouds[otherId], x, y, z);
          const sx = o.x - hx;
          const sy = o.y - hy;
          const sz = o.z - hz;
          const sl = Math.hypot(sx, sy, sz);
          if (sl > 0.012) {
            nx = sx / sl;
            ny = sy / sl;
            nz = sz / sl;
          }
        }
        out.push({
          x,
          y,
          z,
          chamber,
          atrial,
          septal,
          nx,
          ny,
          nz,
        });
      }
    }
  }
  return out;
}


/** Middle of the ventricular mass — where the resultant arrow is rooted. */
export function anatomicResultantOrigin(): THREE.Vector3 {
  return clouds.lv.centroid.clone().add(clouds.rv.centroid).multiplyScalar(0.5);
}

/** Hover label for a spot on the anatomic heart. */
export type AnatomyLabel = { name: string; detail: string };

export type AnatomicValve = AnatomyLabel & {
  id: "mitral" | "tricuspid" | "aortic" | "pulmonary";
  /** Mesh parts that meet at this valve. */
  parts: [string, string];
  center: THREE.Vector3;
  /** Direction of forward flow through the orifice. */
  normal: THREE.Vector3;
  radius: number;
};

function cloudById(id: string): ChamberCloud | null {
  if (id === "lv" || id === "rv" || id === "la" || id === "ra") return clouds[id];
  if (id === "aorta" || id === "pa") return vesselClouds[id];
  return null;
}

/** Vertices of `a` that lie within `thr` of `b` — where two parts are joined. */
function junctionVertices(a: ChamberCloud, b: ChamberCloud, thr: number): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  const thr2 = thr * thr;
  for (let i = 0; i < a.count; i++) {
    const x = a.positions[i * 3]!;
    const y = a.positions[i * 3 + 1]!;
    const z = a.positions[i * 3 + 2]!;
    if (nearestOnCloud(b, x, y, z).d2 < thr2) out.push(new THREE.Vector3(x, y, z));
  }
  return out;
}

let cachedValves: AnatomicValve[] | null = null;

/**
 * The four valves, located where the meshes meet: each sits in the ring where an
 * upstream part (atrium / ventricle) is joined to the downstream one.
 */
export function anatomicValves(): AnatomicValve[] {
  if (cachedValves) return cachedValves;
  const specs: Array<Pick<AnatomicValve, "id" | "name" | "detail" | "parts">> = [
    {
      id: "pulmonary",
      name: "Pulmonary valve",
      detail: "RV outflow tract → pulmonary trunk · semilunar",
      parts: ["rv", "pa"],
    },
    {
      id: "aortic",
      name: "Aortic valve",
      detail: "LV outflow tract → aorta · semilunar · beside the His bundle",
      parts: ["lv", "aorta"],
    },
    {
      id: "mitral",
      name: "Mitral valve",
      detail: "LA → LV · left AV junction · fibrous annulus insulates atria from ventricles",
      parts: ["la", "lv"],
    },
    {
      id: "tricuspid",
      name: "Tricuspid valve",
      detail: "RA → RV · right AV junction · anterior border of the flutter isthmus",
      parts: ["ra", "rv"],
    },
  ];
  const out: AnatomicValve[] = [];
  for (const spec of specs) {
    const up = cloudById(spec.parts[0]);
    const down = cloudById(spec.parts[1]);
    if (!up?.count || !down?.count) continue;
    const ring = [...junctionVertices(up, down, 0.09), ...junctionVertices(down, up, 0.09)];
    if (ring.length < 6) continue;
    const center = new THREE.Vector3();
    for (const p of ring) center.add(p);
    center.multiplyScalar(1 / ring.length);
    const flow = down.centroid.clone().sub(up.centroid).normalize();
    const normal = smallestCovEigen(ring, center, flow);
    const radial = ring
      .map((p) => {
        const d = p.clone().sub(center);
        d.addScaledVector(normal, -d.dot(normal));
        return d.length();
      })
      .sort((a, b) => a - b);
    const radius = radial[Math.floor(radial.length * 0.9)] ?? 0.3;
    out.push({ ...spec, center, normal, radius });
  }
  cachedValves = out;
  return out;
}

function cloudMean(cloud: ChamberCloud, pred: (x: number, y: number, z: number) => boolean): Pt {
  let sx = 0;
  let sy = 0;
  let sz = 0;
  let n = 0;
  for (let i = 0; i < cloud.count; i++) {
    const x = cloud.positions[i * 3]!;
    const y = cloud.positions[i * 3 + 1]!;
    const z = cloud.positions[i * 3 + 2]!;
    if (!pred(x, y, z)) continue;
    sx += x;
    sy += y;
    sz += z;
    n++;
  }
  const c = cloud.centroid;
  return n ? [sx / n, sy / n, sz / n] : [c.x, c.y, c.z];
}

export type PaceLeadId = "ra" | "rvApex" | "rvSeptal" | "rvOt" | "his" | "lbap" | "lvCs";

const leadRoutes = new Map<PaceLeadId, { tip: Pt; path: Pt[] }>();

/**
 * Transvenous course of a pace lead on this model: down the SVC lumen into the RA
 * cavity, then across the tricuspid orifice (RV leads), onto the septal annulus (His)
 * or into the coronary sinus (LV). The tip is the same site the capture field uses.
 */
export function anatomicPaceLeadRoute(id: PaceLeadId): { tip: Pt; path: Pt[] } {
  const cached = leadRoutes.get(id);
  if (cached) return cached;
  const A = ANATOMIC_LANDMARKS;
  const tissue = id === "ra" ? "atrial" : "ventricular";
  const tip = anatomicFocusPosition(id, tissue, [0, 0, 0]);
  const svc = cloudMean(clouds.ra, (_x, y) => y > 0.62);
  const svcTop: Pt = [svc[0], svc[1] + 0.45, svc[2]];
  const svcMouth = cloudMean(clouds.ra, (_x, y) => y > 0.48 && y < 0.58);
  const raMuscle = cloudMean(clouds.ra, (x, y, z) => raCavalFreedom(x, y, z) > 0.95);
  const rvC = clouds.rv.centroid;
  const rvCav: Pt = [rvC.x, rvC.y, rvC.z];
  const tv = anatomicValves().find((v) => v.id === "tricuspid");
  const tvC: Pt = tv ? [tv.center.x, tv.center.y, tv.center.z] : lerpPt(raMuscle, rvCav, 0.5);
  const n = tv ? tv.normal.clone() : new THREE.Vector3(...rvCav).sub(new THREE.Vector3(...raMuscle)).normalize();
  if (tv && n.dot(new THREE.Vector3(...rvCav).sub(tv.center)) < 0) n.negate();
  const tvRa: Pt = [tvC[0] - n.x * 0.14, tvC[1] - n.y * 0.14, tvC[2] - n.z * 0.14];
  const tvRv: Pt = [tvC[0] + n.x * 0.16, tvC[1] + n.y * 0.16, tvC[2] + n.z * 0.16];
  const entry: Pt[] = [svcTop, svc, svcMouth, lerpPt(svcMouth, raMuscle, 0.6)];
  /** Last stretch bows through the cavity rather than cutting along the wall. */
  const approach = (from: Pt, cavity: Pt, bow = 0.35): Pt => lerpPt(lerpPt(from, tip, 0.55), cavity, bow);

  let path: Pt[];
  switch (id) {
    case "ra":
      path = [...entry, approach(entry[3]!, raMuscle, 0.25), tip];
      break;
    case "his":
      path = [...entry, lerpPt(raMuscle, tip, 0.45), approach(raMuscle, raMuscle, 0.15), tip];
      break;
    case "lvCs": {
      const cs = A.csOs;
      const csRa = lerpPt(cs, raMuscle, 0.3);
      // Coronary sinus: posterior AV groove, then a lateral vein down the LV wall.
      const groove1 = nearestHeartSurface(lerpPt(cs, tip, 0.35), -0.03);
      const groove2 = nearestHeartSurface(lerpPt(cs, tip, 0.7), -0.03);
      path = [...entry, lerpPt(raMuscle, csRa, 0.6), csRa, cs, groove1, groove2, tip];
      break;
    }
    default:
      path = [...entry, lerpPt(raMuscle, tvRa, 0.5), tvRa, tvC, tvRv, approach(tvRv, rvCav), tip];
  }
  const out = { tip, path };
  leadRoutes.set(id, out);
  return out;
}

const LABEL = {
  lv: {
    name: "Left ventricle",
    detail: "Thick-walled systemic pump · left bundle fascicles and Purkinje network",
  },
  rv: {
    name: "Right ventricle",
    detail: "Thin-walled pulmonary pump · right bundle branch and moderator band",
  },
  la: {
    name: "Left atrium",
    detail: "Receives the pulmonary veins · reached from the RA by Bachmann's bundle",
  },
  ra: {
    name: "Right atrium",
    detail: "Receives the venae cavae and coronary sinus · SA node and AV node",
  },
  aorta: {
    name: "Ascending aorta",
    detail: "Leaves the LV through the aortic valve",
  },
  pa: {
    name: "Pulmonary trunk",
    detail: "Leaves the RV through the pulmonary valve · to the lungs",
  },
  ivSeptum: {
    name: "Interventricular septum",
    detail:
      "Where LV and RV meet (interventricular groove on the surface) · carries the His bundle and bundle branches · depolarizes first, left → right",
  },
  iaSeptum: {
    name: "Interatrial septum",
    detail: "Where RA and LA meet (interatrial groove on the surface) · fossa ovalis",
  },
  apex: {
    name: "Apex",
    detail: "Tip of the left ventricle · where the bundle branches turn up the free walls",
  },
  rvot: {
    name: "Right ventricular outflow tract",
    detail: "Infundibulum below the pulmonary valve · common origin of PVCs and VT",
  },
  svc: {
    name: "Superior vena cava",
    detail: "Drains into the RA · the SA node sits at this junction",
  },
  ivc: {
    name: "Inferior vena cava",
    detail: "Drains into the RA · posterior border of the cavotricuspid isthmus",
  },
  raa: {
    name: "Right atrial appendage",
    detail: "Anterior pouch of the RA · usual seat of an atrial pacing lead",
  },
  laa: {
    name: "Left atrial appendage",
    detail: "Anterolateral pouch of the LA · where thrombus forms in atrial fibrillation",
  },
} satisfies Record<string, AnatomyLabel>;

/**
 * Welded SVC / IVC stubs on the RA mesh (patient-frame Y). Conduits — not
 * myocardium — so beat morph and activation paint must leave them alone.
 */
/**
 * SVC / IVC stubs welded onto the RA mesh. The IVC junction sits higher than the
 * free stub; atrial emptying must not pull either shaft.
 */
export function isRaCavalStub(x: number, y: number, z: number): boolean {
  if (y > 0.52) return true; // SVC
  // Inferior caval shaft (patient's right of the RA). Wider than the free stub so
  // the junction into the RA floor stays fixed with the vessel.
  if (y >= -0.6) return false;
  if (x > -0.22) return false;
  const radial = Math.hypot(x + 0.56, z);
  return radial < (y < -0.85 ? 0.42 : 0.34);
}

function smooth01(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

/**
 * How much of the RA wall's motion a point keeps: 0 on the SVC / IVC, 1 on atrial
 * muscle, with a soft collar at each junction so the vein never tears from the wall.
 */
export function raCavalFreedom(x: number, y: number, z: number): number {
  const svc = smooth01((y - 0.4) / 0.12);
  const below = smooth01((-0.44 - y) / 0.16);
  const right = smooth01((-0.1 - x) / 0.12);
  const deep = smooth01((-0.8 - y) / 0.05);
  const r0 = 0.34 + 0.08 * deep;
  const radial = Math.hypot(x + 0.56, z);
  const inShaft = smooth01((r0 + 0.12 - radial) / 0.12);
  const ivc = below * right * inShaft;
  return 1 - Math.max(svc, ivc);
}

/** Pulmonary trunk / aorta lumen next to the chamber wall — conduits, not muscle. */
export function isNearGreatVessel(x: number, y: number, z: number): boolean {
  const pa = vesselClouds.pa;
  const ao = vesselClouds.aorta;
  if (pa.count && distToCloud(pa, x, y, z) < 0.12) return true;
  if (ao.count && distToCloud(ao, x, y, z) < 0.12) return true;
  return false;
}

const PV_LABELS: Array<[string, string]> = [
  ["lspv", "Left superior pulmonary vein"],
  ["lipv", "Left inferior pulmonary vein"],
  ["rspv", "Right superior pulmonary vein"],
  ["ripv", "Right inferior pulmonary vein"],
];

/**
 * Name the landmark at a point on one of the heart meshes (`partId` = the mesh hit).
 * Valves and septa are found from where the parts meet, so they need no geometry
 * of their own.
 */
export function anatomicLabelAt(partId: string, p: Pt): AnatomyLabel | null {
  const [x, y, z] = p;
  for (const valve of anatomicValves()) {
    if (!valve.parts.includes(partId)) continue;
    const dx = x - valve.center.x;
    const dy = y - valve.center.y;
    const dz = z - valve.center.z;
    const axial = dx * valve.normal.x + dy * valve.normal.y + dz * valve.normal.z;
    const radial = Math.sqrt(Math.max(0, dx * dx + dy * dy + dz * dz - axial * axial));
    if (Math.abs(axial) < 0.11 && radial < valve.radius * 1.12 + 0.03) {
      return { name: valve.name, detail: valve.detail };
    }
  }
  switch (partId) {
    case "lv":
    case "rv": {
      const other = partId === "lv" ? clouds.rv : clouds.lv;
      const canon = anatomicCanonical(p);
      // Shared LV–RV wall, below the outflow tracts
      if (distToCloud(other, x, y, z) < SEPTAL_GAP && canon.y < -0.12) return LABEL.ivSeptum;
      if (partId === "lv" && canon.y < -1.14) return LABEL.apex;
      if (partId === "rv" && y > 0.12) return LABEL.rvot;
      return LABEL[partId];
    }
    case "ra": {
      // The caval stubs are welded onto the RA mesh at its top and bottom
      if (isRaCavalStub(x, y, z)) return y > 0.52 ? LABEL.svc : LABEL.ivc;
      if (distToCloud(clouds.la, x, y, z) < 0.07) return LABEL.iaSeptum;
      if (z > 0.52 && y > 0.05) return LABEL.raa;
      return LABEL.ra;
    }
    case "la": {
      if (distToCloud(clouds.ra, x, y, z) < 0.07) return LABEL.iaSeptum;
      if (x > 0.64 && z > -0.12) return LABEL.laa;
      focusSites ??= buildFocusSites();
      for (const [key, name] of PV_LABELS) {
        const site = focusSites[key];
        if (site && distPt(site, p) < 0.2) {
          return { name, detail: "Drains into the LA · usual trigger site for atrial fibrillation" };
        }
      }
      return LABEL.la;
    }
    case "aorta":
      return LABEL.aorta;
    case "pa":
      return LABEL.pa;
    default:
      return null;
  }
}

function heartMaterial(color: number, opacity: number): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.62,
    metalness: 0.02,
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
}

/** Lowest ring of a vessel, used to open the chamber wall it springs from. */
function vesselMouth(id: string, band: number): { x: number; y: number; z: number; r: number; y0: number; y1: number } | null {
  const part = parts.find((p) => p.id === id);
  if (!part) return null;
  const pos = part.positions;
  let minY = Infinity;
  for (let i = 1; i < pos.length; i += 3) if (pos[i]! < minY) minY = pos[i]!;
  let n = 0;
  let x = 0;
  let y = 0;
  let z = 0;
  let maxR = 0;
  const pts: Array<[number, number, number]> = [];
  for (let i = 0; i < pos.length; i += 3) {
    const py = pos[i + 1]!;
    if (py > minY + band) continue;
    pts.push([pos[i]!, py, pos[i + 2]!]);
    x += pos[i]!;
    y += py;
    z += pos[i + 2]!;
    n++;
  }
  if (!n) return null;
  x /= n;
  y /= n;
  z /= n;
  for (const p of pts) maxR = Math.max(maxR, Math.hypot(p[0] - x, p[2] - z));
  return { x, y, z, r: maxR, y0: minY - 0.06, y1: minY + band + 0.08 };
}

/** Drop chamber faces that wall off a vessel lumen, so the vessel continues the chamber. */
function openOutflow(geo: THREE.BufferGeometry, mouth: { x: number; y: number; z: number; r: number; y0: number; y1: number }): void {
  const index = geo.getIndex();
  const pos = geo.getAttribute("position");
  if (!index || !(pos instanceof THREE.BufferAttribute)) return;
  const limit = mouth.r * 0.62;
  const keep: number[] = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (let i = 0; i < index.count; i += 3) {
    const ia = index.getX(i);
    const ib = index.getX(i + 1);
    const ic = index.getX(i + 2);
    a.fromBufferAttribute(pos, ia);
    b.fromBufferAttribute(pos, ib);
    c.fromBufferAttribute(pos, ic);
    const cx = (a.x + b.x + c.x) / 3;
    const cy = (a.y + b.y + c.y) / 3;
    const cz = (a.z + b.z + c.z) / 3;
    const inside =
      cy >= mouth.y0 &&
      cy <= mouth.y1 &&
      Math.hypot(cx - mouth.x, cz - mouth.z) < limit;
    if (!inside) keep.push(ia, ib, ic);
  }
  geo.setIndex(keep);
}

/** BodyParts3D chambers in the native patient frame (+X left, +Y superior, +Z anterior). */
export function createAnatomicHeartGroup(): THREE.Group {
  const group = new THREE.Group();
  group.name = "heartShellAnatomic";

  const chambers = new THREE.Group();
  chambers.name = "anatomy-chambers";
  const vessels = new THREE.Group();
  vessels.name = "anatomy-vessels";
  const aorticMouth = vesselMouth("aorta", 0.16);
  const pulmonaryMouth = vesselMouth("pa", 0.1);

  for (const part of parts) {
    if (part.id === "arch") continue;
    if (!CHAMBER_IDS.includes(part.id as (typeof CHAMBER_IDS)[number]) && !VESSEL_IDS.has(part.id)) {
      continue;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(part.positions, 3));
    geo.setIndex(part.indices);
    if (part.id === "lv" && aorticMouth) openOutflow(geo, aorticMouth);
    if (part.id === "rv" && pulmonaryMouth) openOutflow(geo, pulmonaryMouth);
    geo.computeVertexNormals();
    const isVessel = VESSEL_IDS.has(part.id);
    const mesh = new THREE.Mesh(
      geo,
      heartMaterial(HEART_PART_COLOR[part.id] ?? 0x8a5058, isVessel ? 0.22 : 0.4),
    );
    mesh.name = part.id;
    mesh.userData.isAnatomyPart = true;
    mesh.userData.partId = part.id;
    if (isVessel) vessels.add(mesh);
    else chambers.add(mesh);
  }

  group.add(chambers, vessels);
  return group;
}
