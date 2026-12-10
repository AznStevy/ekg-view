import * as THREE from "three";
import { ventricularWallNormal } from "./anatomicHeart";
import authoredLayout from "./data/conduction-layout.json";

export type Vec3 = [number, number, number];

export type PointRef = { landmark: string } | { bend: Vec3 };

export type BranchLayout = {
  id: string;
  name: string;
  radiusStart: number;
  radiusEnd: number;
  points: PointRef[];
};

export type ConductionLayout = {
  version: 1;
  landmarks: Record<string, Vec3>;
  landmarkNames?: Record<string, string>;
  branches: BranchLayout[];
};

export type BranchSpec = {
  id: string;
  name: string;
  radiusStart: number;
  radiusEnd: number;
};

/** Teaching-tract catalog the modeler edits. AVNRT loops are generated, so they stay out. */
export const BRANCH_SPECS: BranchSpec[] = [
  { id: "internodal", name: "Anterior internodal tract", radiusStart: 0.028, radiusEnd: 0.016 },
  { id: "internodal", name: "Bachmann bundle", radiusStart: 0.03, radiusEnd: 0.018 },
  { id: "internodal", name: "Middle internodal tract", radiusStart: 0.022, radiusEnd: 0.014 },
  { id: "internodal", name: "Posterior internodal (Thorel)", radiusStart: 0.024, radiusEnd: 0.014 },
  { id: "internodal", name: "SA node extension (sulcus)", radiusStart: 0.032, radiusEnd: 0.018 },
  { id: "flutter", name: "Cavotricuspid isthmus", radiusStart: 0.008, radiusEnd: 0.007 },
  { id: "flutter", name: "Septal ascending limb", radiusStart: 0.008, radiusEnd: 0.007 },
  { id: "flutter", name: "RA roof", radiusStart: 0.008, radiusEnd: 0.007 },
  { id: "flutter", name: "Crista terminalis (descending)", radiusStart: 0.008, radiusEnd: 0.007 },
  { id: "his", name: "Penetrating His bundle", radiusStart: 0.028, radiusEnd: 0.026 },
  { id: "his", name: "Branching His bundle", radiusStart: 0.032, radiusEnd: 0.028 },
  { id: "rbb", name: "Right bundle branch", radiusStart: 0.012, radiusEnd: 0.007 },
  { id: "rbb", name: "Moderator band", radiusStart: 0.008, radiusEnd: 0.005 },
  { id: "lbb", name: "Left bundle (cascade)", radiusStart: 0.048, radiusEnd: 0.032 },
  { id: "lbb", name: "Left septal fascicle", radiusStart: 0.012, radiusEnd: 0.007 },
  { id: "lbba", name: "Left anterior fascicle", radiusStart: 0.026, radiusEnd: 0.014 },
  { id: "lbbp", name: "Left posterior fascicle", radiusStart: 0.042, radiusEnd: 0.018 },
  { id: "purkinjeR", name: "RV free wall Purkinje · inferior", radiusStart: 0.006, radiusEnd: 0.003 },
  { id: "purkinjeR", name: "RV apical Purkinje", radiusStart: 0.006, radiusEnd: 0.003 },
  { id: "purkinjeR", name: "RV septal Purkinje", radiusStart: 0.006, radiusEnd: 0.003 },
  { id: "purkinjeR", name: "RV free wall Purkinje · ascending", radiusStart: 0.006, radiusEnd: 0.003 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 1a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 1b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 1a1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 1a2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 1b1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 1b2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 2a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 2b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 3a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 3b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 4a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 4b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 4a1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 4a2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 4b1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeR", name: "RV free wall Purkinje · 4b2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV anterior Purkinje · apex", radiusStart: 0.008, radiusEnd: 0.003 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 1a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 1b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 1a1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 1a2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 1b1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 1b2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 2a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 2b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 3a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 3b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 4a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV anterior Purkinje · 4b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV inferior Purkinje · 1a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV inferior Purkinje · 1b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV inferior Purkinje · 1a1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV inferior Purkinje · 1a2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV inferior Purkinje · 1b1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV inferior Purkinje · 1b2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV inferior Purkinje · 2a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV inferior Purkinje · 2b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV posterior Purkinje · 1a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV posterior Purkinje · 1b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV posterior Purkinje · 2a", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV posterior Purkinje · 2b", radiusStart: 0.0044, radiusEnd: 0.0014 },
  { id: "purkinjeL", name: "LV posterior Purkinje · 2a1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV posterior Purkinje · 2a2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV posterior Purkinje · 2b1", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV posterior Purkinje · 2b2", radiusStart: 0.003, radiusEnd: 0.0009 },
  { id: "purkinjeL", name: "LV anterior Purkinje · lateral", radiusStart: 0.008, radiusEnd: 0.003 },
  { id: "purkinjeL", name: "LV anterolateral Purkinje · base", radiusStart: 0.009, radiusEnd: 0.0035 },
  { id: "purkinjeL", name: "LV lateral Purkinje · mid wall", radiusStart: 0.011, radiusEnd: 0.004 },
  { id: "purkinjeL", name: "LV posterolateral Purkinje", radiusStart: 0.01, radiusEnd: 0.004 },
  { id: "purkinjeL", name: "LV posterior Purkinje · base", radiusStart: 0.01, radiusEnd: 0.0035 },
  { id: "purkinjeL", name: "LV septal Purkinje", radiusStart: 0.006, radiusEnd: 0.0025 },
  { id: "accessory", name: "Kent bundle (left lateral)", radiusStart: 0.015, radiusEnd: 0.004 },
  { id: "accessoryR", name: "Kent bundle (right lateral)", radiusStart: 0.015, radiusEnd: 0.004 },
];

export const MAJOR_LANDMARKS = [
  "sa",
  "saSup",
  "saInf",
  "av",
  "hisPen",
  "hisBranch",
  "lbbOrigin",
  "lafTip",
  "lpfMid",
  "lpfBottom",
  "lpfTip",
  "rbbMid",
  "rbbApex",
  "modBand",
  "purkRTip",
  "purkLAntBase",
] as const;

export const LANDMARK_LABELS: Record<string, string> = {
  sa: "SA node",
  saSup: "SA superior",
  saInf: "SA inferior",
  av: "AV node",
  hisPen: "His (penetrating)",
  hisBranch: "His (branching)",
  lbbOrigin: "LBB origin",
  lafTip: "LAF tip",
  lpfMid: "LPF mid",
  lpfBottom: "LPF bottom",
  lpfTip: "LPF tip",
  septalTip: "Septal fascicle tip",
  rbbMid: "RBB mid",
  rbbApex: "RBB apex",
  modBand: "Moderator band",
  purkRTip: "RV Purkinje tip",
  purkLAntBase: "LV anterolateral base",
  ctiLat: "CTI lateral",
  cti1: "CTI mid-lateral",
  cti2: "CTI mid-medial",
  ctiMed: "CTI medial",
  septMid: "RA septal mid",
  septSup: "RA septal superior",
  roofMid: "RA roof mid",
  roofLat: "RA roof lateral",
  antRa: "Anterior internodal",
  ant2: "Anterior internodal 2",
  midRa: "Middle internodal",
  postHigh: "Posterior internodal high",
  postMid: "Posterior internodal mid",
  postIn: "Posterior internodal in",
  csOs: "CS ostium",
  bachRa: "Bachmann RA",
  bachMid: "Bachmann mid",
  bachLa: "Bachmann LA",
  lvApex: "LV apex",
  lvLateral: "LV lateral",
  lvPosterior: "LV posterior",
  lvAnterior: "LV anterior",
  lvPostBase: "LV posterior base",
  lvSeptApex: "LV septal apex",
  lvAntLatBase: "LV anterolateral base (high)",
  lvAntLow: "LV anterior wall",
  lvAntAsc1: "LV anterior ascent",
  rvAsc1: "RV free wall ascent",
  lvAntFork: "LV anterior fork",
  lvAntBaseFork: "LV anterolateral fork",
  lvLatFork: "LV lateral fork",
  rbbOut: "RBB outlet",
  rvApex: "RV apex",
  rvLateral: "RV lateral",
  rvInferior: "RV inferior",
  rvAntMid: "RV anterior mid",
  laPost: "LA posterior wall",
  raFree: "RA free wall",
};

export const SEGMENT_HEX: Record<string, number> = {
  internodal: 0xe8a838,
  flutter: 0x8a9aa8,
  his: 0xff5e6c,
  rbb: 0x5ec8ff,
  lbb: 0x6ae0a8,
  lbba: 0x4ec890,
  lbbp: 0x3ab078,
  purkinjeR: 0x7ad4ff,
  purkinjeL: 0x88f0c0,
  accessory: 0xc070ff,
  accessoryR: 0xa060e8,
};

function copyPt(p: Vec3): Vec3 {
  return [p[0], p[1], p[2]];
}

export function resolveBranchPoints(layout: ConductionLayout, branch: BranchLayout): Vec3[] {
  return branch.points.map((ref) => {
    if ("landmark" in ref) {
      const p = layout.landmarks[ref.landmark];
      if (!p) throw new Error(`Missing landmark ${ref.landmark}`);
      return copyPt(p);
    }
    return copyPt(ref.bend);
  });
}

/** Tracts that run on the ventricular wall and are drawn with a natural meander. */
const WALL_BRANCH_IDS = new Set(["rbb", "lbba", "lbbp", "purkinjeL", "purkinjeR"]);

const organicCache = new Map<string, Vec3[]>();

function hashPhase(text: string, salt: number): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) / 4294967296) * Math.PI * 2;
}

/**
 * Points a tract is actually drawn through. Conduction fibres on the ventricular
 * wall do not run in clean arcs, so between every pair of authored points the path
 * wanders a little from side to side within the wall surface. Authored points stay
 * exactly where they are (forks and tips still meet) and the path leaves each one
 * along its original heading, so the overall trajectory is unchanged. Deterministic:
 * the same layout always gives the same shape.
 */
export function organicBranchPoints(layout: ConductionLayout, branch: BranchLayout): Vec3[] {
  const pts = resolveBranchPoints(layout, branch);
  // The moderator band crosses the RV cavity rather than running on the wall
  const onWall = WALL_BRANCH_IDS.has(branch.id) && !/moderator/i.test(branch.name);
  if (!onWall || pts.length < 2) return pts;
  const key = `${branch.name}|${branch.radiusStart}|${branch.radiusEnd}|${pts
    .map((p) => `${p[0].toFixed(4)},${p[1].toFixed(4)},${p[2].toFixed(4)}`)
    .join(";")}`;
  const cached = organicCache.get(key);
  if (cached) return cached.map(copyPt);

  const vecs = pts.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
  const curve: THREE.Curve<THREE.Vector3> =
    vecs.length === 2
      ? new THREE.LineCurve3(vecs[0]!, vecs[1]!)
      : new THREE.CatmullRomCurve3(vecs, false, "centripetal", 0.5);
  const spans = pts.length - 1;
  let total = 0;
  const spanLen: number[] = [];
  for (let i = 0; i < spans; i++) {
    const len = vecs[i]!.distanceTo(vecs[i + 1]!);
    spanLen.push(len);
    total += len;
  }
  // Two wavelengths that never line up, phased per tract so neighbours differ.
  // Amplitudes keep the heading within ~20° of the authored path.
  const LONG = 0.34;
  const SHORT = 0.13;
  const phaseA = hashPhase(branch.name, 1);
  const phaseB = hashPhase(branch.name, 2);
  const lateral = new THREE.Vector3();
  const prevLateral = new THREE.Vector3();
  let hasPrev = false;
  const tangent = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const point = new THREE.Vector3();

  const out: Vec3[] = [copyPt(pts[0]!)];
  let travelled = 0;
  for (let i = 0; i < spans; i++) {
    const len = spanLen[i]!;
    const steps = Math.max(2, Math.min(18, Math.round(len / 0.028)));
    // Short twigs sway less than long runs; thick bundles need more to read at all
    const radius =
      branch.radiusStart + (branch.radiusEnd - branch.radiusStart) * ((travelled + len * 0.5) / Math.max(1e-6, total));
    const fascicle = branch.id === "lbba" || branch.id === "lbbp";
    const amplitude = Math.min(0.014 + 0.15 * radius, 0.075 * len) * (fascicle ? 0.28 : 1);
    for (let j = 1; j < steps; j++) {
      const v = j / steps;
      const t = spans === 1 ? v : (i + v) / spans;
      curve.getPoint(t, point);
      curve.getTangent(t, tangent);
      const n = ventricularWallNormal([point.x, point.y, point.z]);
      normal.set(n[0], n[1], n[2]);
      lateral.crossVectors(tangent, normal);
      if (lateral.lengthSq() > 1e-8) {
        lateral.normalize();
        // On the septum the nearest wall alternates between LV and RV faces,
        // whose axes oppose — keep one side as "left of travel" along the tract.
        if (hasPrev && lateral.dot(prevLateral) < 0) lateral.negate();
        prevLateral.copy(lateral);
        hasPrev = true;
        const s = travelled + len * v;
        // sin² pins both ends of the span in position and heading
        const pin = Math.sin(Math.PI * v) ** 2;
        const sway = fascicle
          ? 0.45 * Math.sin((2 * Math.PI * s) / LONG + phaseA)
          : Math.sin((2 * Math.PI * s) / LONG + phaseA) +
            0.28 * Math.sin((2 * Math.PI * s) / SHORT + phaseB);
        point.addScaledVector(lateral, amplitude * pin * sway);
      }
      out.push([point.x, point.y, point.z]);
    }
    out.push(copyPt(pts[i + 1]!));
    travelled += len;
  }
  if (organicCache.size > 600) organicCache.clear();
  organicCache.set(key, out);
  return out.map(copyPt);
}

const VENTRICULAR_TRACT_IDS = new Set(["rbb", "lbb", "lbba", "lbbp", "purkinjeL", "purkinjeR"]);

/**
 * Copy of the layout with hairpin turns on ventricular tracts (the apical
 * U-turns) filleted: the corner becomes in-leg → pulled corner → out-leg.
 * A corner landmark is moved rather than dropped, so branches that fork from
 * it start on the rounded path.
 */
export function roundSharpTractCorners(
  layout: ConductionLayout,
  minTurnDeg = 75,
  maxCut = 0.09,
): ConductionLayout {
  const out = cloneLayout(layout);
  const moved = new Set<string>();
  const cosLimit = Math.cos((minTurnDeg * Math.PI) / 180);
  for (const branch of out.branches) {
    if (!VENTRICULAR_TRACT_IDS.has(branch.id) || branch.points.length < 3) continue;
    const refs: PointRef[] = [branch.points[0]!];
    for (let i = 1; i < branch.points.length - 1; i++) {
      const ref = branch.points[i]!;
      const pts = resolveBranchPoints(out, {
        ...branch,
        points: [branch.points[i - 1]!, ref, branch.points[i + 1]!],
      });
      const a = new THREE.Vector3(...pts[0]!);
      const p = new THREE.Vector3(...pts[1]!);
      const b = new THREE.Vector3(...pts[2]!);
      const inLen = p.distanceTo(a);
      const outLen = b.distanceTo(p);
      const u = p.clone().sub(a).normalize();
      const v = b.clone().sub(p).normalize();
      const isLandmark = "landmark" in ref;
      if (
        inLen < 1e-4 ||
        outLen < 1e-4 ||
        u.dot(v) > cosLimit ||
        (isLandmark && moved.has(ref.landmark))
      ) {
        refs.push(ref);
        continue;
      }
      const cut = Math.min(maxCut, 0.3 * Math.min(inLen, outLen));
      const pa = p.clone().addScaledVector(u, -cut);
      const pb = p.clone().addScaledVector(v, cut);
      const corner = p.clone().multiplyScalar(0.5).addScaledVector(pa, 0.25).addScaledVector(pb, 0.25);
      refs.push({ bend: [pa.x, pa.y, pa.z] });
      if (isLandmark) {
        out.landmarks[ref.landmark] = [corner.x, corner.y, corner.z];
        moved.add(ref.landmark);
        refs.push(ref);
      } else {
        refs.push({ bend: [corner.x, corner.y, corner.z] });
      }
      refs.push({ bend: [pb.x, pb.y, pb.z] });
    }
    refs.push(branch.points[branch.points.length - 1]!);
    branch.points = refs;
  }
  return out;
}

function hasLandmark(branch: BranchLayout, key: string): boolean {
  return branch.points.some((p) => "landmark" in p && p.landmark === key);
}

/** Keep the core chain joined: SA→AV→His→bundles/fascicles. */
export function repairTopology(layout: ConductionLayout): ConductionLayout {
  const patch: Array<{ name: string; key: string; where: "start" | "end" }> = [
    { name: "Right bundle branch", key: "rbbApex", where: "end" },
    { name: "Left bundle (cascade)", key: "lbbOrigin", where: "end" },
    { name: "Left septal fascicle", key: "lbbOrigin", where: "start" },
    { name: "Left anterior fascicle", key: "lbbOrigin", where: "start" },
    { name: "Left posterior fascicle", key: "lbbOrigin", where: "start" },
    { name: "Moderator band", key: "rbbMid", where: "start" },
  ];
  for (const { name, key, where } of patch) {
    const branch = layout.branches.find((b) => b.name === name);
    if (!branch || !layout.landmarks[key] || hasLandmark(branch, key)) continue;
    if (where === "start") branch.points.unshift({ landmark: key });
    else branch.points.push({ landmark: key });
  }
  return layout;
}

export function seedConductionLayout(): ConductionLayout {
  return repairTopology(cloneLayout(authoredLayout as unknown as ConductionLayout));
}

export function cloneLayout(layout: ConductionLayout): ConductionLayout {
  return JSON.parse(JSON.stringify(layout)) as ConductionLayout;
}

export function landmarkLabel(key: string, layout?: ConductionLayout): string {
  const custom = layout?.landmarkNames?.[key];
  if (custom) return custom;
  if (LANDMARK_LABELS[key]) return LANDMARK_LABELS[key];
  if (key.startsWith("sulcus")) return `Sulcus ${key.slice(6)}`;
  const tree = key.match(/^(ant|inf|post|rv)(\d.*)$/);
  if (tree) {
    const region = { ant: "LV ant", inf: "LV inf", post: "LV post", rv: "RV wall" }[tree[1]];
    return `${region} · ${tree[2]}`;
  }
  return key;
}

export function uniqueLandmarkKey(layout: ConductionLayout, name: string): string {
  const base =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "") || "node";
  let key = base;
  let n = 2;
  while (layout.landmarks[key]) {
    key = `${base}_${n}`;
    n += 1;
  }
  return key;
}
