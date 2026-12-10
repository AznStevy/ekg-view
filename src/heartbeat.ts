import * as THREE from "three";
import { isNearGreatVessel, raCavalFreedom } from "./anatomicHeart";

export type HeartBeat = {
  /** Call after impulses and vectors have been placed for this frame. */
  update: (
    mark: string,
    dt: number,
    nowMs: number,
    phase: string,
    tCycle: number,
    cycleSec: number,
    /** Same bead/field activation drive as the overlays (0–1). */
    mech?: { atrial: number; ventricular: number },
  ) => void;
  /**
   * Resting spot of a point seen on the beating wall now (heart frame), so a
   * marker placed mid-beat stays on the surface. `part` is the chamber mesh name.
   */
  restPoint: (p: THREE.Vector3, part?: string) => THREE.Vector3;
};

type Axis = {
  apex: THREE.Vector3;
  axisN: THREE.Vector3;
  axisLen: number;
  /** Where the atrial wave starts. */
  sa: THREE.Vector3;
  /** Atria empty toward this point (the AV valves), including the polar cap. */
  atrialCenter: THREE.Vector3;
  /** Centres of the bound atrial meshes; loose objects follow the nearest. */
  atriaCenters: THREE.Vector3[];
};

/** Which beat moves a mesh. "auto" blends by height (conduction, beads, leads). */
type Chamber = "auto" | "ventricular" | "atrial";

type Morph = {
  mesh: THREE.Mesh;
  chamber: Chamber;
  /** Atrial meshes empty toward their own centre. */
  center: THREE.Vector3;
  rest: Float32Array;
  /** Resting local vertex → heart space of this model. */
  toHeart: THREE.Matrix4;
  fromHeart: THREE.Matrix4;
  normals: boolean;
  /** Rest pose already written — skip the vertex loop until the beat returns. */
  idle: boolean;
  /** Quantized squeeze last used to refresh normals. */
  normStamp: number;
};

const scratch = new THREE.Vector3();
const point = new THREE.Vector3();
const local = new THREE.Vector3();

function smoother(t: number): number {
  const x = THREE.MathUtils.clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

function ramp(edge0: number, edge1: number, value: number): number {
  return smoother((value - edge0) / (edge1 - edge0));
}

function nearestAtrium(axis: Axis, x: number, y: number, z: number): THREE.Vector3 {
  let best = axis.atrialCenter;
  let bestD = Infinity;
  for (const c of axis.atriaCenters) {
    const d = (c.x - x) ** 2 + (c.y - y) ** 2 + (c.z - z) ** 2;
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

/**
 * One displacement for every point. The fraction of the way in depends only on
 * height along the long axis, so the shell and the conduction inside it scale
 * together instead of the inner tree pulling away.
 *
 * The ventricular wave starts at the apex as the QRS begins and reaches the
 * base by the end of the QRS. The atrial wave starts at the SA node and
 * crosses the atrial cap during the P wave.
 */
function displace(
  axis: Axis,
  x: number,
  y: number,
  z: number,
  systole: number,
  atrial: number,
  qrsU: number,
  atrialU: number,
  out: THREE.Vector3,
  chamber: Chamber = "auto",
  center: THREE.Vector3 = nearestAtrium(axis, x, y, z),
): void {
  const px = x - axis.apex.x;
  const py = y - axis.apex.y;
  const pz = z - axis.apex.z;
  const along = (px * axis.axisN.x + py * axis.axisN.y + pz * axis.axisN.z) / axis.axisLen;
  const ax = axis.axisN.x * along * axis.axisLen;
  const ay = axis.axisN.y * along * axis.axisLen;
  const az = axis.axisN.z * along * axis.axisLen;
  const rx = px - ax;
  const ry = py - ay;
  const rz = pz - az;

  // The atria hang well below the AV ring along this axis, so chamber meshes
  // never take the other chamber's beat; only loose objects blend by height.
  const split = ramp(0.8, 0.9, along);
  const ventWeight = chamber === "ventricular" ? 1 : chamber === "atrial" ? 0 : 1 - split;
  const atrialWeight = chamber === "atrial" ? 1 : chamber === "ventricular" ? 0 : split;

  // Ventricles run from the apex to the AV ring (~0.95); the ring squeezes less.
  const ventMask = ventWeight * ramp(-0.04, 0.08, along) * (1 - 0.6 * ramp(0.75, 1.05, along));
  const ventLead = THREE.MathUtils.clamp(along / 0.95, 0, 1);
  const ventWave = smoother(THREE.MathUtils.clamp((qrsU - ventLead * 0.62) / 0.24, 0, 1));

  const spread = Math.hypot(x - axis.sa.x, z - axis.sa.z) / 0.85;
  const atrialWave = smoother(THREE.MathUtils.clamp((atrialU - Math.min(1, spread) * 0.35) / 0.25, 0, 1));
  const atrialAmt = atrial * atrialWeight * atrialWave;

  const k = systole * ventMask * ventWave * 0.11 + atrialAmt * 0.04;
  const shift =
    -systole * ventMask * ventWave * ramp(0.12, 0.45, along) * (1 - ramp(0.7, 0.95, along)) * 0.072;
  const pull = atrialAmt * 0.16;
  out.set(
    -rx * k + axis.axisN.x * shift + (center.x - x) * pull,
    -ry * k + axis.axisN.y * shift + (center.y - y) * pull,
    -rz * k + axis.axisN.z * shift + (center.z - z) * pull,
  );
}

function makeAxis(apex: THREE.Vector3, base: THREE.Vector3, sa: THREE.Vector3, atrialCenter: THREE.Vector3): Axis {
  const axis = base.clone().sub(apex);
  return { apex, axisN: axis.clone().normalize(), axisLen: axis.length(), sa, atrialCenter, atriaCenters: [] };
}

/** Anatomic mesh is already in the patient frame. Apex and base match the cath-view heart. */
function anatomicAxis(): Axis {
  return makeAxis(
    new THREE.Vector3(0.62, -1.2, 0.32),
    new THREE.Vector3(0.12, 0.25, 0.08),
    new THREE.Vector3(-0.7, 0.35, 0.3),
    new THREE.Vector3(-0.05, -0.02, 0.04),
  );
}

function bind(roots: THREE.Object3D[], axis: Axis): { morphs: Morph[]; axis: Axis } {
  const morphs: Morph[] = [];
  for (const root of roots) {
    root.updateWorldMatrix(true, true);
    const rootInv = new THREE.Matrix4().copy(root.matrixWorld).invert();
    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || obj.name === "pulse") return;
      // Aorta, pulmonary artery, and the arch stay still. They are conduits, not muscle.
      if (obj.name === "aorta" || obj.name === "pa" || obj.name === "arch") return;
      // Field blankets share chamber geometry — morphing them would double the beat
      // and drag the caval stubs that the RA pass leaves fixed.
      if (obj.name.startsWith("blanket-")) return;
      const attr = obj.geometry.getAttribute("position");
      if (!(attr instanceof THREE.BufferAttribute)) return;
      const toHeart = new THREE.Matrix4().multiplyMatrices(rootInv, obj.matrixWorld);
      const chamber: Chamber =
        obj.name === "la" || obj.name === "ra"
          ? "atrial"
          : obj.name === "lv" || obj.name === "rv" || obj.name === "ivSeptum"
            ? "ventricular"
            : "auto";
      const center = axis.atrialCenter.clone();
      if (chamber === "atrial") {
        center.set(0, 0, 0);
        const v = new THREE.Vector3();
        for (let i = 0; i < attr.count; i++) center.add(v.fromBufferAttribute(attr, i).applyMatrix4(toHeart));
        center.divideScalar(Math.max(1, attr.count));
        axis.atriaCenters.push(center);
      }
      morphs.push({
        mesh: obj,
        chamber,
        center,
        rest: new Float32Array(attr.array as ArrayLike<number>),
        toHeart,
        fromHeart: toHeart.clone().invert(),
        normals:
          obj.name === "lv" ||
          obj.name === "rv" ||
          obj.name === "la" ||
          obj.name === "ra" ||
          obj.name === "heartBody" ||
          obj.name === "heartCavity" ||
          obj.name === "ivSeptum",
        idle: false,
        normStamp: -1,
      });
    });
  }
  return { morphs, axis };
}

function applyMorphs(
  morphs: Morph[],
  axis: Axis,
  systole: number,
  atrial: number,
  qrsU: number,
  atrialU: number,
) {
  const idle = systole < 0.012 && atrial < 0.012;
  const normStamp = Math.round(systole * 12) + Math.round(atrial * 12) * 40;
  for (const item of morphs) {
    if (idle && item.idle) continue;
    const attr = item.mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
    const rest = item.rest;
    if (idle) {
      for (let i = 0; i < rest.length; i += 3) {
        attr.setXYZ(i / 3, rest[i]!, rest[i + 1]!, rest[i + 2]!);
      }
      attr.needsUpdate = true;
      if (item.normals && item.normStamp !== 0) {
        item.mesh.geometry.computeVertexNormals();
        item.normStamp = 0;
      }
      item.idle = true;
      continue;
    }
    item.idle = false;
    for (let i = 0; i < rest.length; i += 3) {
      local.set(rest[i]!, rest[i + 1]!, rest[i + 2]!).applyMatrix4(item.toHeart);
      // Caval stubs are part of the RA mesh. The SVC and IVC stay still and the
      // atrial wall eases into them (mesh-local coords, same frame as the labels).
      const freedom =
        item.mesh.name === "ra" ? raCavalFreedom(rest[i]!, rest[i + 1]!, rest[i + 2]!) : 1;
      if (freedom <= 0.001) {
        attr.setXYZ(i / 3, rest[i]!, rest[i + 1]!, rest[i + 2]!);
        continue;
      }
      // Pulmonary trunk / aorta mouths on the chamber wall stay still — conduits.
      if (
        (item.mesh.name === "rv" || item.mesh.name === "lv") &&
        isNearGreatVessel(rest[i]!, rest[i + 1]!, rest[i + 2]!)
      ) {
        attr.setXYZ(i / 3, rest[i]!, rest[i + 1]!, rest[i + 2]!);
        continue;
      }
      displace(axis, local.x, local.y, local.z, systole, atrial, qrsU, atrialU, scratch, item.chamber, item.center);
      if (freedom < 1) scratch.multiplyScalar(freedom);
      point.copy(local).add(scratch).applyMatrix4(item.fromHeart);
      attr.setXYZ(i / 3, point.x, point.y, point.z);
    }
    attr.needsUpdate = true;
    if (item.normals && item.normStamp !== normStamp) {
      item.mesh.geometry.computeVertexNormals();
      item.normStamp = normStamp;
    }
  }
}

/** Impulse balls and vector arrows are repositioned from the resting tree each frame. */
function follow(
  obj: THREE.Object3D,
  axis: Axis,
  systole: number,
  atrial: number,
  qrsU: number,
  atrialU: number,
) {
  // Containers keep their frame; only leaves ride the beat, or the offset of every
  // nested level would stack and accumulate frame after frame.
  if (!obj.visible) return;
  if (obj.children.length) {
    for (const child of obj.children) follow(child, axis, systole, atrial, qrsU, atrialU);
    return;
  }
  ride(obj, axis, systole, atrial, qrsU, atrialU);
}

function chamberOfPart(part: string | undefined): Chamber {
  if (part === "la" || part === "ra") return "atrial";
  if (part === "lv" || part === "rv" || part === "ivSeptum") return "ventricular";
  return "auto";
}

/** Same motion a vertex of mesh `part` takes at rest point (x, y, z). */
function partDisplace(
  axis: Axis,
  x: number,
  y: number,
  z: number,
  systole: number,
  atrial: number,
  qrsU: number,
  atrialU: number,
  out: THREE.Vector3,
  part: string | undefined,
): void {
  const freedom = part === "ra" ? raCavalFreedom(x, y, z) : 1;
  if (freedom <= 0.001 || ((part === "rv" || part === "lv") && isNearGreatVessel(x, y, z))) {
    out.set(0, 0, 0);
    return;
  }
  displace(axis, x, y, z, systole, atrial, qrsU, atrialU, out, chamberOfPart(part));
  if (freedom < 1) out.multiplyScalar(freedom);
}

/** Moves one object (and whatever hangs off it) with the wall under it. */
function ride(
  obj: THREE.Object3D,
  axis: Axis,
  systole: number,
  atrial: number,
  qrsU: number,
  atrialU: number,
) {
  const ud = obj.userData as {
    beatRest?: THREE.Vector3;
    beatPlaced?: THREE.Vector3;
    /** Chamber mesh the object sits on; it then moves exactly like that wall. */
    beatPart?: string;
  };
  // Not re-placed by its owner since last frame: start again from the resting spot.
  if (ud.beatRest && ud.beatPlaced && obj.position.equals(ud.beatPlaced)) obj.position.copy(ud.beatRest);
  const rest = (ud.beatRest ??= new THREE.Vector3()).copy(obj.position);
  partDisplace(axis, rest.x, rest.y, rest.z, systole, atrial, qrsU, atrialU, scratch, ud.beatPart);
  obj.position.add(scratch);
  (ud.beatPlaced ??= new THREE.Vector3()).copy(obj.position);
}

function followPulses(
  root: THREE.Object3D,
  axis: Axis,
  systole: number,
  atrial: number,
  qrsU: number,
  atrialU: number,
) {
  root.traverse((obj) => {
    if (obj.name === "pulse") ride(obj, axis, systole, atrial, qrsU, atrialU);
  });
}

function followVectors(
  root: THREE.Object3D,
  axis: Axis,
  systole: number,
  atrial: number,
  qrsU: number,
  atrialU: number,
) {
  for (const child of root.children) follow(child, axis, systole, atrial, qrsU, atrialU);
}

/**
 * Contraction locked to the strip. The anatomic heart uses the same long-axis
 * field as the cath-view model.
 */
export function createHeartBeat(opts: {
  anatomicRoot: THREE.Object3D;
  anatomicVectors: THREE.Object3D;
  deviceLeads: THREE.Object3D;
  /** Markers placed in the heart frame after setup (e.g. the stimulate site) that ride the wall. */
  riders?: THREE.Object3D[];
}): HeartBeat {
  const anatomic = bind([opts.anatomicRoot, opts.deviceLeads], anatomicAxis());
  let systole = 0;
  let atrial = 0;
  let qrsU = 0;
  let atrialU = 0;

  return {
    update(mark, dt, nowMs, phase, tCycle, cycleSec, mech) {
      const vf = /\bVF\b|chaotic undulations/i.test(phase);
      const afib = /fibrillat/i.test(phase);
      const s = 0.86 / Math.max(0.25, cycleSec);
      const t = ((tCycle % 1) + 1) % 1;

      // Prefer the same bead/field drive as the overlays. Fall back to strip
      // windows only when mech is unavailable.
      let systoleTarget = 0;
      let atrialTarget = 0;
      if (vf) {
        systoleTarget = 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(nowMs * 0.03));
        atrialTarget = 0;
        qrsU = 1;
        atrialU = 0;
      } else if (mech) {
        // Electromechanical coupling: electrical drive → delayed mechanical squeeze,
        // then fade with recovery (T) — never snap off when beads leave.
        const v = THREE.MathUtils.clamp(mech.ventricular, 0, 1);
        const a = THREE.MathUtils.clamp(mech.atrial, 0, 1);
        systoleTarget = v;
        atrialTarget = afib
          ? 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(nowMs * 0.022))
          : a;
        // Apex→base / SA→AV wave progress tracks the rising limb of the drive.
        if (v > qrsU) qrsU += (v - qrsU) * Math.min(1, dt * 22);
        else qrsU += (v - qrsU) * Math.min(1, dt * 4);
        if (a > atrialU) atrialU += (a - atrialU) * Math.min(1, dt * 24);
        else atrialU += (a - atrialU) * Math.min(1, dt * 5);
      } else {
        const q0 = 0.28 * s;
        const q1 = 0.4 * s;
        const hold = 0.5 * s;
        const tEnd = 0.74 * s;
        const p0 = 0.05 * s;
        const p1 = 0.15 * s;
        if (t >= q0 && t < tEnd && (mark === "QRS" || mark === "ST" || mark === "T")) {
          if (t < q1) {
            qrsU = smoother((t - q0) / Math.max(1e-4, q1 - q0));
            systoleTarget = qrsU;
          } else if (t < hold) {
            qrsU = 1;
            systoleTarget = 1;
          } else {
            qrsU = 1;
            systoleTarget = 1 - smoother((t - hold) / Math.max(1e-4, tEnd - hold));
          }
        } else if (mark === "QRS") {
          qrsU = Math.min(1, qrsU + dt / 0.11);
          systoleTarget = qrsU;
        } else if (mark === "ST") {
          qrsU = 1;
          systoleTarget = 0.85;
        } else if (mark === "T") {
          qrsU = 1;
          systoleTarget = Math.max(0, 0.55 - smoother((t - hold) / Math.max(1e-4, tEnd - hold)) * 0.55);
        } else {
          qrsU = Math.max(0, qrsU - dt / 0.2);
          systoleTarget = 0;
        }
        if (afib) {
          atrialTarget = 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(nowMs * 0.022));
          atrialU = 1;
        } else if (t >= p0 && t < p1 + 0.08 * s && (mark === "P" || mark === "PR")) {
          atrialU =
            t < p1
              ? smoother((t - p0) / Math.max(1e-4, p1 - p0))
              : 1 - smoother((t - p1) / (0.08 * s));
          atrialTarget = mark === "P" ? atrialU : atrialU * 0.4;
        } else if (mark === "P") {
          atrialU = Math.min(1, atrialU + dt / 0.1);
          atrialTarget = atrialU;
        } else {
          atrialU = Math.max(0, atrialU - dt / 0.15);
          atrialTarget = 0;
        }
      }

      // Ventricle lags electrical activation slightly (EM delay); atrium is faster.
      const followV = 1 - Math.exp(-Math.max(0.001, dt) * (mech ? 16 : 18));
      const followA = 1 - Math.exp(-Math.max(0.001, dt) * (mech ? 14 : 18));
      systole += (systoleTarget - systole) * followV;
      atrial += (atrialTarget - atrial) * followA;
      if (systole < 0.008) systole = 0;
      if (atrial < 0.008) atrial = 0;

      applyMorphs(anatomic.morphs, anatomic.axis, systole, atrial, qrsU, atrialU);
      followPulses(opts.anatomicRoot, anatomic.axis, systole, atrial, qrsU, atrialU);
      followVectors(opts.anatomicVectors, anatomic.axis, systole, atrial, qrsU, atrialU);
      for (const r of opts.riders ?? []) {
        if (r.visible) ride(r, anatomic.axis, systole, atrial, qrsU, atrialU);
      }
    },
    restPoint(p, part) {
      // Displacement is small and smooth, so a few fixed-point steps invert it.
      const rest = p.clone();
      const d = new THREE.Vector3();
      for (let i = 0; i < 4; i++) {
        partDisplace(anatomic.axis, rest.x, rest.y, rest.z, systole, atrial, qrsU, atrialU, d, part);
        rest.copy(p).sub(d);
      }
      return rest;
    },
  };
}
