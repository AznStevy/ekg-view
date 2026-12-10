/**
 * Headless numeric check of the vector field + resultant (no browser needed).
 *
 *   npx esbuild scripts/field-check.mts --bundle --platform=node --format=esm \
 *     --outfile=node_modules/.cache/field-check.mjs --log-level=warning
 *   node node_modules/.cache/field-check.mjs [finding] [anatomic|simplified] [-v]
 *
 * Steps one beat at 60 fps exactly like the page does and reports, in the patient
 * frame (+x left, +y superior, +z anterior):
 *   - the lead dipole vs the summed field, frame by frame and integrated over QRS / T
 *   - how transmural the free-wall arrows are, and which way the septal arrows point
 *   - the order regions light up (septum → apex → base in a normal beat)
 */
import * as THREE from "three";

const canvasStub = () => ({
  width: 0,
  height: 0,
  style: {},
  getContext: () =>
    new Proxy(
      {},
      {
        get: (_t, k) =>
          k === "measureText" ? () => ({ width: 10 }) : k === "canvas" ? {} : () => undefined,
        set: () => true,
      },
    ),
});
(globalThis as Record<string, unknown>).document = {
  createElement: canvasStub,
  createElementNS: canvasStub,
};

const { createConductionSystem } = await import("../src/conductionAnatomy");
const { createActivationVectors } = await import("../src/activationVectors");
const { sampleWave, setMapQrsTiming } = await import("../src/ekgWaveforms");
const {
  branchesForFinding,
  branchesFromBundleBlocks,
  findingUsesNsrPaperTiming,
  scaleNsrPaperBranches,
} = await import("../src/pathwayTiming");
const { fitCardiacVector } = await import("../src/leadAxes");
const { getFinding } = await import("../src/findings");
const { gatingLesionSegments } = await import("../src/branchBlock");
const { anatomicFieldSeeds, anatomicCanonical } = await import("../src/anatomicHeart");
const { myocardialCaptureFoci, defaultEctopySite } = await import("../src/ectopyFocus");

type Layout = "anatomic" | "simplified";
const finding = (process.argv[2] ?? "nsr") as Parameters<typeof sampleWave>[0];
const layout = (process.argv[3] ?? "anatomic") as Layout;
const verbose = process.argv.includes("-v");

const BBB_BLOCKS: Record<string, string[]> = {
  rbbb: ["rbb"],
  lbbb: ["lbb"],
  lafb: ["lbba"],
  lpfb: ["lbbp"],
  rbbbLafb: ["rbb", "lbba"],
  rbbbLpfb: ["rbb", "lbbp"],
  sgarbossa: ["lbb"],
};

const conduction = createConductionSystem(layout);
const vectors = createActivationVectors(
  conduction.getPathwayProbes(),
  layout,
  conduction.getCurveLayout(),
);
vectors.setMeanVisible(true);
vectors.setFieldVisible(true);

const f = getFinding(finding);
const cycleSec = f.cycleSec;
let branches = BBB_BLOCKS[finding]
  ? branchesFromBundleBlocks(BBB_BLOCKS[finding] as never)
  : branchesForFinding(finding);
if (findingUsesNsrPaperTiming(finding)) branches = scaleNsrPaperBranches(branches, cycleSec);
const lesionIds = BBB_BLOCKS[finding] ? gatingLesionSegments(BBB_BLOCKS[finding] as never) : [];
const foci = myocardialCaptureFoci(finding, defaultEctopySite(finding));

const fieldGroup = vectors.root.getObjectByName("vectorField")!;
const meanGroup = vectors.root.getObjectByName("meanVectors")!;
const arrows = fieldGroup.children.filter(
  (c): c is THREE.ArrowHelper => c instanceof THREE.ArrowHelper,
);
const meanArrow = meanGroup.getObjectByName("resultantArrow")!;

const UP = new THREE.Vector3(0, 1, 0);
const arrowDir = (a: THREE.Object3D) => UP.clone().applyQuaternion(a.quaternion);
/** Field strength of an arrow, recovered from its opacity (0.1 + 0.62 · intensity). */
const arrowIntensity = (a: THREE.ArrowHelper) => {
  const m = a.line.material as THREE.LineBasicMaterial;
  return Math.max(0, (m.opacity - 0.1) / 0.62);
};

type Region = "septum" | "lv" | "rv" | "atria";
type Info = {
  region: Region;
  /** Wall axis (endocardium → epicardium; LV → RV on the septum). */
  outward: THREE.Vector3 | null;
  /** Base (0) → apex (1) along the ventricle. */
  apical: number;
  /** Wall thickness × patch area — how much dipole this arrow stands for. */
  weight: number;
};

const seeds = layout === "anatomic" ? anatomicFieldSeeds() : [];
const seedPos = seeds.map((s) => new THREE.Vector3(s.x, s.y, s.z));
/** Patch area per seed from the spacing to its nearest neighbours. */
const seedArea = seeds.map((s, i) => {
  const d2: number[] = [];
  for (let j = 0; j < seeds.length; j++) {
    if (i === j || seeds[j]!.atrial !== s.atrial) continue;
    d2.push(seedPos[i]!.distanceToSquared(seedPos[j]!));
  }
  d2.sort((a, b) => a - b);
  return (d2[0]! + d2[1]! + d2[2]!) / 3;
});
const medianArea = [...seedArea].sort((a, b) => a - b)[Math.floor(seedArea.length / 2)] ?? 1;
const WALL: Record<Region, number> = { lv: 1, septum: 0.55, rv: 0.4, atria: 0.3 };

// Arrows are only positioned once they are first shown, so classify lazily.
const infoCache = new Map<THREE.ArrowHelper, Info>();
const infoOf = (a: THREE.ArrowHelper): Info => {
  let hit = infoCache.get(a);
  if (!hit) {
    hit = classify(a);
    infoCache.set(a, hit);
  }
  return hit;
};
const classify = (a: THREE.ArrowHelper): Info => {
  if (layout !== "anatomic") {
    const p = a.position;
    const region: Region = p.y > 0.04 ? "atria" : Math.abs(p.x) < 0.08 ? "septum" : p.x >= 0 ? "lv" : "rv";
    return { region, outward: null, apical: Math.min(1, Math.max(0, -p.y / 1.3)), weight: WALL[region] };
  }
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < seedPos.length; i++) {
    const d = seedPos[i]!.distanceToSquared(a.position);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  const s = seeds[best]!;
  const region: Region = s.atrial ? "atria" : s.septal ? "septum" : (s.chamber as "lv" | "rv");
  const canon = anatomicCanonical(a.position);
  return {
    region,
    outward: new THREE.Vector3(s.nx, s.ny, s.nz),
    apical: Math.min(1, Math.max(0, (0.04 - canon.y) / 1.34)),
    weight: WALL[region] * Math.min(2.5, Math.max(0.4, seedArea[best]! / medianArea)),
  };
};

const fmt = (v: THREE.Vector3) =>
  `(${v.x.toFixed(2).padStart(5)},${v.y.toFixed(2).padStart(5)},${v.z.toFixed(2).padStart(5)})`;
const unit = (v: THREE.Vector3) => (v.lengthSq() > 1e-12 ? v.clone().normalize() : v.clone());
const deg = (a: THREE.Vector3, b: THREE.Vector3) =>
  a.lengthSq() < 1e-10 || b.lengthSq() < 1e-10
    ? NaN
    : (Math.acos(Math.max(-1, Math.min(1, unit(a).dot(unit(b))))) * 180) / Math.PI;
const num = (v: number, w = 6, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "-").padStart(w);

console.log(`finding=${finding} layout=${layout} cycle=${cycleSec}s arrows=${arrows.length}`);
console.log(
  "  t    mark  leadDipole(L,sup,ant)  |d|   fieldSum(L,sup,ant)   angle  gold   sept  lv  rv atr  transmural  septL→R",
);

const FPS = 60;
const dt = 1 / FPS / cycleSec;
const frames = Math.round(1 / dt);
const total = frames * 2; // first beat warms the smoothing
const acc = {
  QRS: { ekg: new THREE.Vector3(), field: new THREE.Vector3() },
  T: { ekg: new THREE.Vector3(), field: new THREE.Vector3() },
  P: { ekg: new THREE.Vector3(), field: new THREE.Vector3() },
};
/** Per ventricular arrow: when it lit, its direction as it activated, and as it recovered. */
type Track = { litAt: number; n: number; act: THREE.Vector3; last: THREE.Vector3; w: number };
const tracks = new Map<THREE.ArrowHelper, Track>();
const wasVisible = new Set<THREE.ArrowHelper>();
let goldAcc = 0;
let goldW = 0;

for (let i = 0; i < total; i++) {
  const tCycle = (i * dt) % 1;
  setMapQrsTiming({ qrsDurationSec: vectors.getQrsDurationSec(cycleSec), cycleSec });
  const s = sampleWave(finding, tCycle);
  const args = {
    tCycle,
    active: s.active,
    finding,
    mark: s.mark,
    cycleSec,
    branches,
    lesionIds,
  };
  conduction.updateImpulse(args);
  vectors.update({
    ...args,
    leads: s.leads,
    ectopyFocus: foci.length ? foci : null,
    preExcitation: null,
    fronts: conduction.getActiveFronts(args),
  });
  const measuring = i >= total - frames;

  const v = fitCardiacVector(s.leads);
  const ekg = new THREE.Vector3(v.x, -v.y, v.z ?? 0);
  const ventMark = s.mark === "QRS" || s.mark === "ST" || s.mark === "T";
  const sum = new THREE.Vector3();
  const n: Record<Region, number> = { septum: 0, lv: 0, rv: 0, atria: 0 };
  let trans = 0;
  let transW = 0;
  let sept = 0;
  let septW = 0;
  for (const a of arrows) {
    if (!a.visible) {
      wasVisible.delete(a);
      continue;
    }
    const inf = infoOf(a);
    const d = arrowDir(a);
    const w = arrowIntensity(a) * inf.weight;
    const vent = inf.region !== "atria";
    const justLit = !wasVisible.has(a);
    wasVisible.add(a);
    if (!measuring) continue;
    n[inf.region]++;
    if (vent) {
      let tr = tracks.get(a);
      if (!tr && justLit) {
        tr = { litAt: tCycle, n: 0, act: new THREE.Vector3(), last: new THREE.Vector3(), w: inf.weight };
        tracks.set(a, tr);
      }
      if (tr) {
        if (tr.n < 4) tr.act.add(d);
        tr.n++;
        tr.last.copy(d);
      }
    }
    if (vent !== ventMark) continue;
    sum.addScaledVector(d, w);
    if (inf.outward && inf.region === "septum") {
      sept += d.dot(inf.outward) * w;
      septW += w;
    } else if (inf.outward && vent) {
      trans += d.dot(inf.outward) * w;
      transW += w;
    }
  }
  if (!measuring) continue;
  const bucket = s.mark === "QRS" ? acc.QRS : s.mark === "T" ? acc.T : s.mark === "P" ? acc.P : null;
  if (bucket) {
    bucket.ekg.add(ekg);
    bucket.field.add(sum);
  }
  const ang = deg(ekg, sum);
  const goldAng = meanArrow.visible ? deg(ekg, arrowDir(meanArrow)) : NaN;
  if (Number.isFinite(goldAng) && ekg.length() > 0.2) {
    goldAcc += goldAng * ekg.length();
    goldW += ekg.length();
  }
  if ((verbose || i % 2 === 0) && (s.mark !== "TP" || verbose)) {
    console.log(
      `${tCycle.toFixed(3)} ${s.mark.padEnd(4)} ${fmt(ekg)} ${ekg.length().toFixed(2)}  ${fmt(sum)} ` +
        `${num(ang, 5, 0)}° ${num(goldAng, 4, 0)}°  ` +
        `${String(n.septum).padStart(4)} ${String(n.lv).padStart(3)} ${String(n.rv).padStart(3)} ${String(n.atria).padStart(3)}  ` +
        `${num(transW > 0 ? trans / transW : NaN, 9)}  ${num(septW > 0 ? sept / septW : NaN, 7)}`,
    );
  }
}

console.log("\n== summary ==");
console.log(
  `lead dipole, mean over the strip's   P ${fmt(unit(acc.P.ekg))}   QRS ${fmt(unit(acc.QRS.ekg))}   T ${fmt(unit(acc.T.ekg))}`,
);
console.log(
  `P field (same frames) ${fmt(unit(acc.P.field))}  angle to P dipole ${num(deg(acc.P.ekg, acc.P.field), 4, 0)}°`,
);
console.log(`gold resultant vs lead dipole (|d|>0.2): ${num(goldAcc / Math.max(1e-6, goldW), 4, 1)}°`);

// The wall field follows the impulse animation, which reaches the myocardium later
// than the strip's QRS, so compare the activation sequence itself with the QRS axis.
const list = [...tracks.entries()].map(([a, tr]) => ({ a, tr, inf: infoOf(a) }));
if (list.length) {
  list.sort((x, y) => x.tr.litAt - y.tr.litAt);
  const sumOf = (xs: typeof list, pick: (t: Track) => THREE.Vector3) => {
    const out = new THREE.Vector3();
    for (const x of xs) out.addScaledVector(unit(pick(x.tr)), x.tr.w);
    return out;
  };
  const third = Math.ceil(list.length / 3);
  const parts = {
    early: list.slice(0, third),
    middle: list.slice(third, third * 2),
    late: list.slice(third * 2),
  };
  const act = sumOf(list, (t) => t.act);
  const rec = sumOf(list, (t) => t.last);
  console.log(
    `ventricular activation ${list[0]!.tr.litAt.toFixed(3)}..${list[list.length - 1]!.tr.litAt.toFixed(3)} (${list.length} arrows)`,
  );
  console.log(
    `  activation vector ${fmt(unit(act))}   angle to QRS dipole ${num(deg(act, acc.QRS.ekg), 4, 0)}°`,
  );
  for (const [k, xs] of Object.entries(parts)) {
    const comp: Record<string, number> = {};
    for (const x of xs) comp[x.inf.region] = (comp[x.inf.region] ?? 0) + 1;
    console.log(`    ${k.padEnd(7)} ${fmt(unit(sumOf(xs, (t) => t.act)))}  ${JSON.stringify(comp)}`);
  }
  console.log(
    `  recovery vector   ${fmt(unit(rec))}   angle to T dipole   ${num(deg(rec, acc.T.ekg), 4, 0)}°`,
  );
  const by: Record<string, { pol: number; trans: number; n: number }> = {};
  for (const x of list) {
    const e = (by[x.inf.region] ??= { pol: 0, trans: 0, n: 0 });
    e.pol += unit(x.tr.act).dot(unit(x.tr.last));
    if (x.inf.outward) e.trans += unit(x.tr.act).dot(x.inf.outward);
    e.n++;
  }
  console.log("  per region: activation · wall axis (septum = LV→RV), recovery polarity vs activation (+ concordant)");
  for (const [r, e] of Object.entries(by)) {
    console.log(`    ${r.padEnd(7)} wall axis ${num(e.trans / e.n, 5)}   polarity ${num(e.pol / e.n, 5)}`);
  }
  const groups: Record<string, number[]> = {};
  for (const x of list) {
    const band = x.inf.apical > 0.66 ? "apical" : x.inf.apical > 0.33 ? "mid" : "basal";
    (groups[`${x.inf.region}-${band}`] ??= []).push(x.tr.litAt);
  }
  const rows = Object.entries(groups)
    .map(([k, ts]) => ({ k, n: ts.length, t: ts.reduce((s, x) => s + x, 0) / ts.length }))
    .sort((a, b) => a.t - b.t);
  console.log("  first lit (mean cycle fraction):");
  for (const r of rows) console.log(`    ${r.k.padEnd(14)} n=${String(r.n).padStart(3)}  t=${r.t.toFixed(3)}`);
}
