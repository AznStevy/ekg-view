import * as THREE from "three";
import type { CycleMark, LeadId } from "./ekgWaveforms";
import type { FindingId, SegmentId } from "./findings";
import { avrtKentSide } from "./findings";
import {
  FIELD_ELLIPSOID,
  SEPTUM_WALL,
  AV_JUNCTION,
  inSeptum,
  projectOntoMyocardialShell,
  projectOntoSeptum,
  ellipsoidNormal,
  ellipsoidNorm2,
  myocardialTravelDistance,
  septumCoords,
} from "./heartEllipsoid";
import {
  activationSeedKey,
  buildActivationGraph,
  buildActivationMap,
  transmuralRepolDir,
  type ActivationGraph,
  type ActivationMapResult,
  type ActivationSeed,
} from "./activationMap";
import { KENT_ATRIAL_INSERT } from "./ectopyFocus";
import {
  anatomicAvPlane,
  anatomicAvSide,
  anatomicCanonical,
  anatomicFieldSeeds,
  anatomicFocusPosition,
  anatomicResultantOrigin,
  anatomicKentAtrialInsert,
  avNearHis,
  avSignedDistance,
  clampDirToFibrousPlane,
  isNearGreatVessel,
  raCavalFreedom,
  type FibrousAvPlane,
  type HeartStyle,
} from "./anatomicHeart";
import type {
  ActiveFront,
  BranchWindow,
  PathwayCurveLayout,
  PathwayProbePoint,
} from "./pathwayTiming";
import {
  branchesForFinding,
  DEFAULT_PATHWAY_CURVE_LAYOUT,
  effectiveImpulseWindow,
  findingUsesNsrPaperTiming,
  groupsForMark,
  NSR_PAPER_SEC,
  scaleIfNsrPaper,
} from "./pathwayTiming";

/** Expanding myocardial wavefront from a free focus (PVC / paced / VT). */
export type MyocardialFocusOpts = {
  pos: [number, number, number];
  color?: number;
  /** Cycle fraction when capture begins */
  t0?: number;
  /** Cycle fraction per shell-arc unit (smaller = faster spread) */
  speed?: number;
  /** How long the expanding wave stays active (cycle fraction) */
  waveDur?: number;
  /** Focus fire-pulse duration (cycle fraction) */
  fireDur?: number;
  /** Cycle fraction when the marker fires (pacer spike); defaults to `t0` */
  fireT0?: number;
  /** Which shell the wave drives (pace RA → atrial, RV/LV → ventricular) */
  tissue?: "atrial" | "ventricular";
  /** Myocardium vs His/LBAP conduction-tissue capture */
  capture?: "myocardium" | "conduction";
  /** Named site / lead — lets the anatomic heart seat the focus on the real chamber */
  label?: string;
};

function normalizeFoci(
  focus: MyocardialFocusOpts | MyocardialFocusOpts[] | null | undefined,
): MyocardialFocusOpts[] {
  if (!focus) return [];
  return Array.isArray(focus) ? focus : [focus];
}

/** Kent-tip eccentric field during antidromic pre-excitation / delta. */
export type PreExcitationOpts = {
  pos: [number, number, number];
  color?: number;
  t0?: number;
  t1?: number;
};

export type VectorView = {
  root: THREE.Group;
  setFieldVisible: (v: boolean) => void;
  /**
   * Heart wall the activation blanket is painted on. Shares the live chamber
   * geometry so the sheet rides the beat and covers the muscle continuously.
   */
  bindFieldShell: (shell: THREE.Object3D) => void;
  /** QRS width from earliest→latest ventricular LAT (seconds) */
  getQrsDurationSec: (cycleSec: number) => number;
  getQrsFrac: () => number;
  /**
   * How much of each blocked territory the myocardial wave has captured right now
   * (0–1), so a blocked tract only engages passively once the field reaches it.
   */
  getPassiveEngage: () => { left: number; right: number; laf: number; lpf: number };
  /**
   * Atrial / ventricular activation strength (0–1) from live beads + field.
   * Heartbeat uses this so contraction is locked to the same physiology.
   */
  getMechDrive: () => { atrial: number; ventricular: number };
  update: (opts: {
    mark: CycleMark;
    active: SegmentId[];
    finding: FindingId;
    tCycle: number;
    /** Cycle length in seconds — used for physiologic arrow lag (~40 ms) */
    cycleSec?: number;
    /** Optional lead voltages for magnitude coupling to the EKG */
    leads?: Partial<Record<LeadId, number>>;
    /** Stim / custom schedule — same windows as impulse animation */
    branches?: BranchWindow[];
    /** Per-branch impulse fronts with travel direction */
    fronts?: ActiveFront[];
    /** Field-first ectopic / paced myocardial capture (one or many pace leads) */
    ectopyFocus?: MyocardialFocusOpts | MyocardialFocusOpts[] | null;
    /** Antidromic AVRT pre-excitation myocardial field */
    preExcitation?: PreExcitationOpts | null;
    /** Lesioned tracts — suppress field along blocked pathways */
    lesionIds?: SegmentId[];
  }) => void;
};

type FieldSample = {
  pos: THREE.Vector3;
  tissue: "atrial" | "ventricular" | "insulator";
  nearestId: SegmentId;
  nearestColor: number;
  dir: THREE.Vector3;
  /** Smoothed display direction so arrows don't flicker between frames */
  dirSmooth: THREE.Vector3;
  /** Parametric position along nearest pathway (0–1) */
  pathU: number;
  /** Distance to nearest conduction pathway probe */
  pathDist: number;
  /** Depolarization arrival time (NSR-baked; remapped live) */
  actTime: number;
  /** Local wavefront direction arrow */
  arrow: THREE.ArrowHelper;
  /** Activation ball — lit on conduction tissue while depolarized */
  ball: THREE.Mesh;
  /** Soft residual so the field fades instead of blinking off */
  glow: number;
  /** 0 = pathway color, 1 = ectopy/focus color — smoothed handoff */
  pvcBlend: number;
  /** Smoothed display color (avoids orange ↔ blue/green snaps) */
  colorSmooth: THREE.Color;
  /**
   * Transmural axis. Free wall: out of the chamber (endocardium → epicardium).
   * Anatomic septum: LV side → RV side.
   */
  outward: THREE.Vector3;
  septal?: boolean;
  /**
   * Chamber-relative position for left / right / fascicle logic (x > 0 LV free wall,
   * x < 0 RV free wall, z > 0 anterior LV). Same object as `pos` on the simplified heart.
   */
  canon: THREE.Vector3;
  /** > 0 ventricular side of the AV junction, < 0 atrial side */
  avSide: number;
  /** Sits where a Kent bundle bridges the AV groove */
  kentCross: boolean;
  /** This beat's atrial activation time, held so recovery follows the same sweep. */
  atrialLatch: number;
  /** Tract colour that activated this atrial sample (inherited when it has no own tract). */
  atrialColor: number;
};

/** Short display lag: intact ventricular field is fully engaged near the R peak. */
/** Field arrows track myocardial LAT closely so the QRS and ventricular field match. */
const ARROW_AFTER_DEPOL_SEC = 0.003;

const FIELD_REPOL_GREY = 0x9aa4ae;
/** Atrial myocardial spread between neighbouring samples (~1 m/s; seconds per model unit). */
const ATRIAL_MYO_SEC_PER_UNIT = 0.06;

const SEGMENT_FIELD_COLOR: Partial<Record<SegmentId, number>> = {
  sa: 0xf0c040,
  internodal: 0xe8a838,
  flutter: 0x8a9aa8,
  av: 0xff7a4a,
  avnrtSlow: 0x9aa4ae,
  avnrtFast: 0xb0b8c0,
  his: 0xff5e6c,
  rbb: 0x5ec8ff,
  lbb: 0x6ae0a8,
  lbba: 0x4ec890,
  lbbp: 0x3ab078,
  purkinjeR: 0x7ad4ff,
  purkinjeL: 0x88f0c0,
  accessory: 0xc070ff,
  accessoryR: 0xa060e8,
  myocardiumA: 0xd08090,
  myocardiumV: 0xc06070,
};

/**
 * Traveling activation front with a soft dissipating trail (not a hard snap-off).
 */
/**
 * Ventricular myocardium coverage across the cycle:
 * fade in at LAT → crest → plateau through ST → soft fade across T → quiet.
 * `recAge` is age since local recovery (negative = still plateau).
 */
function ventricularBlanket(age: number, recAge = -1): number {
  if (!Number.isFinite(age) || age < -0.02) return 0;
  if (age < 0) {
    const x = (age + 0.02) / 0.02;
    return 0.5 * x * x;
  }
  const crest = Math.exp(-age / 0.05);
  let plateau = 0.4 + 0.35 * crest;
  if (Number.isFinite(recAge) && recAge > -0.05) {
    // Orderly recovery across the T window — no pop-off at APD.
    if (recAge >= 0.32) return Math.max(0, crest * 0.08);
    const u = Math.max(0, (recAge + 0.05) / 0.37);
    const ease = (1 - u) * (1 - u);
    plateau *= ease;
  }
  return Math.max(crest * 0.85, plateau);
}

function activationWavefront(age: number, width = 0.055): number {
  if (!Number.isFinite(age)) return 0;
  const w = Math.max(0.028, width);
  if (age < -w * 0.55) return 0;
  if (age < 0) {
    const x = 1 + age / (w * 0.55);
    return Math.max(0, x * x);
  }
  // Long exponential wake — field dissipates behind the crest instead of snapping off
  return Math.exp(-age / (w * 2.85));
}

/**
 * Ventricular recovery envelope — crest at local recovery + soft T-wave trail.
 * (Ventricular recovery times are remapped into the T window, so this trail
 * stays inside the T segment on the strip.)
 */
function recoveryEnvelope(age: number): number {
  if (!Number.isFinite(age) || age < -0.04) return 0;
  if (age < 0) {
    const x = 1 + age / 0.04;
    return Math.max(0, x * x);
  }
  const crest = Math.exp(-(age * age) / (2 * 0.055 * 0.055));
  const trail = age < 0.48 ? Math.exp(-age / 0.2) * 0.7 : 0;
  return Math.max(crest, trail);
}

/**
 * Atrial recovery (Ta) — shorter than ventricular T, but a smooth fade (not a cut).
 * Crest near local recovery, then a brief trail that dies before mid-ST.
 */
function atrialRecoveryEnvelope(age: number): number {
  if (!Number.isFinite(age) || age < -0.035) return 0;
  if (age < 0) {
    const x = 1 + age / 0.035;
    return Math.max(0, x * x) * 0.7;
  }
  if (age > 0.22) return 0;
  const crest = Math.exp(-(age * age) / (2 * 0.04 * 0.04));
  const trail = Math.exp(-age / 0.09) * 0.55;
  return Math.max(crest, trail) * 0.7;
}

/**
 * Age since an activation / recovery event (cycle fraction).
 * Never wrap large negative ages into the positive window — that resurrected the
 * previous beat's late LV recovery as grey field *before* the next depolarization.
 */
function fieldAge(t: number, eventT: number, longCycle: boolean): number {
  let age = t - eventT;
  if (!Number.isFinite(age)) return -1;
  if (longCycle) {
    if (age < -0.06) return -1;
    return age;
  }
  // Only fold a finished positive trail that ran past mid-cycle into the next
  // strip coordinate — never promote "before this event" into "during trail".
  if (age > 0.85) age -= 1;
  return age;
}

/** True for atrial myocardium / internodal / flutter / PV-focus / RA-pace colors. */
function isAtrialFieldColor(hex: number): boolean {
  return (
    hex === 0xf0c040 ||
    hex === 0xe8a838 ||
    hex === 0xe040fb ||
    hex === 0xd08090 ||
    hex === 0xff8a1a || // RA appendage pace lead
    hex === 0x8a9aa8 ||
    hex === SEGMENT_FIELD_COLOR.sa ||
    hex === SEGMENT_FIELD_COLOR.internodal ||
    hex === SEGMENT_FIELD_COLOR.flutter ||
    hex === SEGMENT_FIELD_COLOR.myocardiumA
  );
}

/** Orange ectopy-focus field colors (PVC / ventricular pace) — not Kent purple. */
function isEctopyFieldColor(hex: number): boolean {
  return hex === 0xff8844 || hex === 0xffaa66 || hex === 0xff6a3a || hex === 0xe040fb;
}

function isKentFieldColor(hex: number): boolean {
  return (
    hex === (SEGMENT_FIELD_COLOR.accessory ?? 0xc070ff) ||
    hex === (SEGMENT_FIELD_COLOR.accessoryR ?? 0xa060e8) ||
    hex === 0xc070ff
  );
}

function isAtrialFrontId(id: SegmentId): boolean {
  return (
    id === "sa" ||
    id === "internodal" ||
    id === "flutter" ||
    id === "myocardiumA" ||
    id === "avnrtSlow" ||
    id === "avnrtFast"
  );
}

/**
 * General AV-plane rule for the teaching field:
 * Atrial sources must not drive myocardium across the fibrous AV plane into the
 * ventricle, except (1) AV-node → His penetration corridor, or (2) near an
 * accessory pathway when Kent is live.
 */
function nearKentAvCross(pos: THREE.Vector3, nearestId: SegmentId, plane: FibrousAvPlane): boolean {
  if (nearestId === "accessory" || nearestId === "accessoryR") return true;
  // Left Kent hugs the mitral AV groove; right Kent the tricuspid groove.
  const side = avSignedDistance(plane, pos);
  if (side > 0.32 || side < -0.14) return false;
  const leftKent = pos.x > 0.32 && pos.z > -0.2 && pos.z < 0.38;
  const rightKent = pos.x < -0.32 && pos.z > -0.08 && pos.z < 0.5;
  return leftKent || rightKent;
}

function atrialSourceMayDriveSample(
  s: FieldSample,
  accessoryLive: boolean,
  avNodeLive: boolean,
  plane: FibrousAvPlane,
): boolean {
  // Stay on the atrial side of the AV junction
  if (s.tissue === "atrial" && s.avSide <= 0.02) return true;
  // Accessory pathway: atrial field may cross only near the Kent insertion
  if (accessoryLive && s.kentCross) return true;
  // AV node activation may engage the node / His gap only (not free-wall ventricle)
  if (
    avNodeLive &&
    (s.nearestId === "av" || s.nearestId === "his") &&
    avNearHis(plane, s.pos, plane.hisGapR * 2.6)
  ) {
    return true;
  }
  return false;
}

function makeArrow(color: number, length: number): THREE.ArrowHelper {
  const arrow = new THREE.ArrowHelper(
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(0, 0, 0),
    length,
    color,
    length * 0.28,
    length * 0.16,
  );
  arrow.line.material = new THREE.LineBasicMaterial({
    color,
    transparent: true,
    opacity: 0.9,
  });
  const coneMat = arrow.cone.material;
  if (coneMat instanceof THREE.MeshBasicMaterial) {
    coneMat.transparent = true;
    coneMat.opacity = 0.9;
  }
  return arrow;
}

/**
 * Relative conduction-fiber caliber → local field strength.
 * Left network is anatomically broader — green must light as LBB travels;
 * right stays present but must not flood the whole ventricle.
 */
function frontMass(id: SegmentId): number {
  switch (id) {
    case "sa":
      return 1.25;
    case "internodal":
    case "flutter":
      return 1.35;
    case "av":
    case "avnrtSlow":
    case "avnrtFast":
      return 0.95;
    case "his":
      return 0.85;
    case "lbb":
      return 1.85;
    case "lbbp":
      return 1.55;
    case "lbba":
      return 1.5;
    case "purkinjeL":
      return 1.7;
    case "rbb":
      return 1.05;
    case "purkinjeR":
      return 1.1;
    case "accessory":
    case "accessoryR":
      return 1.45;
    default:
      return 1;
  }
}

function isLeftHpsId(id: SegmentId | undefined): boolean {
  return id === "lbb" || id === "lbba" || id === "lbbp" || id === "purkinjeL";
}

function isRightHpsId(id: SegmentId | undefined): boolean {
  return id === "rbb" || id === "purkinjeR";
}

/** Mild left preference — LV territory larger; right still lights with RBB tip. */
function hpsFieldBalance(id: SegmentId | undefined): number {
  if (isLeftHpsId(id)) return 1.15;
  if (isRightHpsId(id)) return 0.95;
  return 1;
}

/**
 * Near the AV base, shell-tangents can go circumferential (sideways ring).
 * Soften that without forcing arrows apexward/down — basal trajectories should
 * keep their LAT direction and stop at the fibrous plane via length clipping.
 */
function biasVentricularApexward(dir: THREE.Vector3, s: FieldSample, plane: FibrousAvPlane): void {
  const pos = s.pos;
  const side = s.avSide;
  if (side >= 0.28) return;
  const basal = Math.max(0, 1 - side / 0.28);
  const n = plane.normal;
  const rx = pos.x - plane.origin.x;
  const ry = pos.y - plane.origin.y;
  const rz = pos.z - plane.origin.z;
  const along = rx * n.x + ry * n.y + rz * n.z;
  const px = rx - n.x * along;
  const py = ry - n.y * along;
  const pz = rz - n.z * along;
  const cx = n.y * pz - n.z * py;
  const cy = n.z * px - n.x * pz;
  const cz = n.x * py - n.y * px;
  const circLen = Math.hypot(cx, cy, cz);
  if (circLen > 1e-6) {
    const ux = cx / circLen;
    const uy = cy / circLen;
    const uz = cz / circLen;
    const circDot = dir.x * ux + dir.y * uy + dir.z * uz;
    const k = 0.55 + 0.35 * basal;
    dir.x -= ux * circDot * k;
    dir.y -= uy * circDot * k;
    dir.z -= uz * circDot * k;
  }
  if (dir.lengthSq() > 1e-10) dir.normalize();
}

/** Inferior His propagation with mild divergence toward each side of the septum. */
function setHisPropagationDir(
  out: THREE.Vector3,
  samplePos: THREE.Vector3,
  frontPos: THREE.Vector3,
  plane: FibrousAvPlane,
): void {
  out.set(samplePos.x - frontPos.x, samplePos.y - frontPos.y, samplePos.z - frontPos.z);
  out.addScaledVector(plane.normal, -out.dot(plane.normal));
  if (out.lengthSq() > 1e-8) out.normalize().multiplyScalar(0.28);
  else out.set(samplePos.x >= frontPos.x ? 0.22 : -0.22, 0, 0);
  out.add(plane.normal);
  out.normalize();
}

/** True if hex is an RV / right-HPS field color. */
function isRightFieldColor(hex: number): boolean {
  return hex === 0x5ec8ff || hex === 0x7ad4ff || hex === SEGMENT_FIELD_COLOR.rbb || hex === SEGMENT_FIELD_COLOR.purkinjeR;
}

/** True if hex is an LV / left-HPS field color. */
function isLeftFieldColor(hex: number): boolean {
  return (
    hex === 0x6ae0a8 ||
    hex === 0x88f0c0 ||
    hex === 0x4ec890 ||
    hex === 0x3ab078 ||
    hex === SEGMENT_FIELD_COLOR.lbb ||
    hex === SEGMENT_FIELD_COLOR.lbba ||
    hex === SEGMENT_FIELD_COLOR.lbbp ||
    hex === SEGMENT_FIELD_COLOR.purkinjeL
  );
}

/**
 * Hard chamber color lock for NSR teaching: blue stays in RV, green in LV.
 * Complete BBB: allow intact-side color to paint the blocked free wall (myocardial fill).
 */
function chamberLockedFieldColor(
  pos: THREE.Vector3,
  color: number,
  originId?: SegmentId,
  blockedChamber?: "left" | "right" | null,
): number {
  if (Math.abs(pos.x) < 0.1) return color;
  // LBBB: blue (right) may own LV free wall; RBBB: green may own RV free wall
  if (blockedChamber === "left" && pos.x > 0.06) return color;
  if (blockedChamber === "right" && pos.x < -0.06) return color;
  if (pos.x > 0.1 && (isRightHpsId(originId) || isRightFieldColor(color))) {
    return SEGMENT_FIELD_COLOR.purkinjeL ?? 0x88f0c0;
  }
  if (pos.x < -0.1 && (isLeftHpsId(originId) || isLeftFieldColor(color))) {
    return SEGMENT_FIELD_COLOR.purkinjeR ?? 0x5ec8ff;
  }
  return color;
}

/**
 * Recovery arrows follow how *this* region activated — stay in the same ventricle.
 * Raw LAT gradients often point at late LV wall and make every arrow stream leftward.
 */
function fillChamberLocalRepolDir(
  out: THREE.Vector3,
  depolDir: THREE.Vector3,
  localFiber: THREE.Vector3,
  originId: SegmentId | undefined,
  sample: FieldSample,
  plane: FibrousAvPlane,
): void {
  if (depolDir.lengthSq() > 1e-10) out.copy(depolDir);
  else out.copy(localFiber);
  // Local Purkinje / bundle tangent keeps each chamber's own sense of travel
  out.lerp(localFiber, 0.45);

  // The ±X suppression below is a simplified-heart rule (ventricles side by side on X).
  const sideBySide = sample.canon === sample.pos;
  const cx = sample.canon.x;
  const rightSide =
    sideBySide && (isRightHpsId(originId) || (!isLeftHpsId(originId) && cx < -0.06));
  const leftSide =
    sideBySide && (isLeftHpsId(originId) || (!isRightHpsId(originId) && cx > 0.1));

  if (rightSide) {
    // RV: suppress contralateral (+X / LV) pull from the global LAT gradient
    if (out.x > 0) out.x *= 0.12;
    if (localFiber.x < 0) out.x += localFiber.x * 0.35;
  } else if (leftSide) {
    // LV: suppress contralateral (−X / RV) pull
    if (out.x < 0) out.x *= 0.12;
    if (localFiber.x > 0) out.x += localFiber.x * 0.35;
  }

  projectSampleOntoWall(out, sample);
  biasVentricularApexward(out, sample, plane);
  if (out.lengthSq() > 1e-10) out.normalize();
  else {
    out.copy(localFiber);
    if (out.lengthSq() > 1e-10) out.normalize();
    else out.copy(plane.normal);
  }
}

function projectSampleOntoWall(dir: THREE.Vector3, s: FieldSample): THREE.Vector3 {
  if (s.septal) {
    if (dir.lengthSq() < 1e-10) dir.set(1, 0, 0);
    else dir.normalize();
    return dir;
  }
  const n = s.outward;
  if (n.lengthSq() < 1e-10) {
    if (dir.lengthSq() > 1e-10) dir.normalize();
    return dir;
  }
  dir.addScaledVector(n, -dir.dot(n));
  if (dir.lengthSq() < 1e-10) {
    const up = Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    dir.crossVectors(n, up);
  }
  return dir.normalize();
}

/**
 * EKG QRS mark window (cycle fraction) — ventricular field depol must live here.
 * Matches NSR_WINDOWS in ekgWaveforms (His → end of Purkinje depolarization).
 */
function paperScaleFrac(cycleSec: number): number {
  return NSR_PAPER_SEC / Math.max(0.25, cycleSec);
}

function qrsDepolWindow(finding: FindingId, cycleSec = NSR_PAPER_SEC): { t0: number; t1: number } {
  const s = findingUsesNsrPaperTiming(finding) ? paperScaleFrac(cycleSec) : 1;
  switch (finding) {
    case "avrtAntiLeft":
    case "avrtAntiRight":
      return { t0: 0.08, t1: 0.4 };
    case "lbbb":
    case "sgarbossa":
    case "rbbb":
    case "lafb":
    case "lpfb":
    case "rbbbLafb":
    case "rbbbLpfb":
    case "ivcd":
      return { t0: 0.26 * s, t1: 0.52 * s };
    // Span sets the paced QRS width on the strip: RV apex ~160 ms, septal/RVOT ~140,
    // BiV ~130, His ~100, LBAP ~110.
    case "pacedVentricular":
      return { t0: 0.19, t1: 0.37 };
    case "pacedDual":
      return { t0: 0.31, t1: 0.48 };
    case "pacedRvSeptal":
    case "pacedRvot":
      return { t0: 0.31, t1: 0.46 };
    case "pacedBiv":
      return { t0: 0.31, t1: 0.45 };
    case "pacedHis":
      return { t0: 0.34, t1: 0.445 };
    case "pacedLbap":
      return { t0: 0.31, t1: 0.425 };
    case "pacedAtrial":
      return { t0: 0.32, t1: 0.44 };
    case "pvc":
    case "vt":
    case "vtMonoLbbb":
    case "vtMonoRbbb":
      return { t0: 0.28, t1: 0.55 };
    default:
      return { t0: 0.26 * s, t1: 0.46 * s };
  }
}

/**
 * True when the strip has one ventricular activation near the fixed NSR QRS window.
 * Multi-beat / irregular findings keep absolute branch-timed LATs (no remap).
 */
function findingUsesFixedQrsAlign(finding: FindingId): boolean {
  switch (finding) {
    case "afib":
    case "aflutterCcw":
    case "aflutterCw":
    case "av2i":
    case "av2ii":
    case "av21":
    case "av31":
    case "pvc":
    case "pac":
    case "sinusPause":
    case "saExitBlock":
    case "sickSinus":
    case "tachyBrady":
    case "failureToPace":
    case "failureToCapture":
    case "failureToSense":
    case "torsades":
    case "vtPoly":
    case "vt":
    case "vtMonoLbbb":
    case "vtMonoRbbb":
    case "av3":
    case "av3Junctional":
    case "vfCoarse":
    case "vfFine":
      return false;
    default:
      return true;
  }
}

/** QRS onsets in a multi-beat schedule (His windows; Purkinje if no His). */
function qrsBeatOnsets(branches: BranchWindow[]): number[] {
  // A His window that stops part-way (Mobitz II block below the node) never reaches the QRS.
  const his = branches.filter((b) => b.id === "his" && (b.u1 ?? 1) > 0.9).map((b) => b.t0);
  const src = his.length
    ? his
    : branches.filter((b) => b.id === "purkinjeL" || b.id === "purkinjeR").map((b) => b.t0);
  src.sort((a, b) => a - b);
  const out: number[] = [];
  for (const t0 of src) {
    if (!out.length || t0 - out[out.length - 1]! > 0.03) out.push(t0);
  }
  return out;
}

/**
 * Dijkstra LAT is a single time per sample. On multi-QRS strips, re-express that
 * offset onto the beat that is currently depolarizing so later QRS complexes
 * still light the ventricles.
 */
function reanchorToBeat(
  lat: number,
  recovery: number,
  t: number,
  onsets: number[],
  leadIn: number,
): { lat: number; recovery: number } {
  if (!(lat < 1e8) || onsets.length < 2) return { lat, recovery };
  const apd = Math.max(0.03, recovery - lat);
  let home = onsets[0]!;
  for (const q of onsets) {
    if (lat + 0.015 >= q) home = q;
  }
  let now = onsets[0]!;
  for (const q of onsets) {
    if (t + leadIn >= q) now = q;
  }
  if (Math.abs(now - home) < 0.008) return { lat, recovery };
  const nLat = now + (lat - home);
  return { lat: nLat, recovery: nLat + apd };
}

/**
 * EKG T-wave mark window — both ventricles' grey recovery must live here together.
 * Matches NSR_WINDOWS T (ventricular repolarization).
 */
function tWaveRepolWindow(finding: FindingId, cycleSec = NSR_PAPER_SEC): { t0: number; t1: number } {
  const s = findingUsesNsrPaperTiming(finding) ? paperScaleFrac(cycleSec) : 1;
  switch (finding) {
    case "avrtAntiLeft":
    case "avrtAntiRight":
      return { t0: 0.48, t1: 0.72 };
    case "lbbb":
    case "sgarbossa":
    case "rbbb":
    case "lafb":
    case "lpfb":
    case "rbbbLafb":
    case "rbbbLpfb":
    case "ivcd":
      return { t0: 0.54 * s, t1: 0.78 * s };
    case "pacedVentricular":
      return { t0: 0.455, t1: 0.715 };
    case "pacedDual":
      return { t0: 0.555, t1: 0.795 };
    case "pacedRvSeptal":
    case "pacedRvot":
    case "pacedBiv":
      return { t0: 0.565, t1: 0.805 };
    case "pacedHis":
    case "pacedLbap":
      return { t0: 0.51, t1: 0.75 };
    case "pacedAtrial":
      return { t0: 0.54, t1: 0.78 };
    case "pvc":
    case "vt":
    case "vtMonoLbbb":
    case "vtMonoRbbb":
      return { t0: 0.56, t1: 0.82 };
    default: {
      if (!findingUsesNsrPaperTiming(finding)) return { t0: 0.54, t1: 0.74 };
      const qrsOn = 0.29 * s;
      const qtSec = Math.max(0.26, Math.min(0.5, 0.4 * Math.sqrt(cycleSec)));
      const tMu = Math.min(0.9, qrsOn + (qtSec * 0.62) / cycleSec);
      const tSig = Math.min(0.09, (qtSec * 0.15) / cycleSec);
      return { t0: Math.max(qrsOn + 0.04, tMu - 1.6 * tSig), t1: Math.min(0.96, tMu + 2.2 * tSig) };
    }
  }
}

/**
 * Remap ventricular LATs into the EKG QRS window (order-preserving).
 * NSR / no complete BBB: left and right chambers are each stretched onto the
 * *same* QRS window so both ventricles depolarize together.
 * With LBBB/RBBB: one global remap keeps the blocked-side delay.
 */
function alignVentricularLatToQrs(
  map: ActivationMapResult,
  finding: FindingId,
  samples: { tissue: string; pos: THREE.Vector3; canon?: THREE.Vector3 }[],
  syncChambers: boolean,
  cycleSec = NSR_PAPER_SEC,
): void {
  const { t0: q0, t1: q1 } = qrsDepolWindow(finding, cycleSec);
  const targetSpan = Math.max(0.04, q1 - q0);

  const sideOf = (pos: THREE.Vector3): "left" | "right" | "septum" => {
    if (Math.abs(pos.x) < 0.08) return "septum";
    return pos.x >= 0 ? "left" : "right";
  };

  const remap = (lat: number, a0: number, a1: number): number => {
    if (!(a1 > a0) || !Number.isFinite(a0)) return q0 + 0.45 * targetSpan;
    const u = Math.min(1, Math.max(0, (lat - a0) / (a1 - a0)));
    return q0 + u * targetSpan;
  };

  if (!syncChambers) {
    // Complete BBB: shift so earliest LAT meets QRS onset, but KEEP absolute delays
    // so myocardial fill of the blocked chamber continues through late QRS / ST.
    const v0 = map.ventLatMin;
    const v1 = map.ventLatMax;
    if (!(v1 > v0) || v0 >= 1e8) {
      map.ventLatMin = q0;
      map.ventLatMax = q1;
      map.qrsFrac = targetSpan;
      return;
    }
    const shift = q0 - v0;
    // Paced capture: the whole wall sweep fits the paced QRS on the strip.
    const squeeze = finding.startsWith("paced") ? Math.min(1, targetSpan / (v1 - v0)) : 1;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (let i = 0; i < map.samples.length; i++) {
      if (samples[i]?.tissue !== "ventricular") continue;
      const st = map.samples[i]!;
      if (st.lat >= 1e8) continue;
      // QRS alignment may delay activation, but it must never move myocardium
      // ahead of the conduction-derived arrival that seeded the LAT map.
      const conductionLat = st.lat;
      st.lat =
        squeeze < 1
          ? q0 + (conductionLat - v0) * squeeze
          : Math.max(conductionLat, conductionLat + shift);
      st.recovery = st.lat + st.apd;
      minLat = Math.min(minLat, st.lat);
      maxLat = Math.max(maxLat, st.lat);
    }
    map.ventLatMin = Number.isFinite(minLat) ? minLat : q0;
    map.ventLatMax = maxLat;
    map.qrsFrac = Math.max(targetSpan, maxLat - map.ventLatMin);
    return;
  }

  // Intact NSR: per-chamber stretch onto the shared QRS window
  let l0 = Infinity;
  let l1 = -Infinity;
  let r0 = Infinity;
  let r1 = -Infinity;
  let s0 = Infinity;
  let s1 = -Infinity;
  for (let i = 0; i < map.samples.length; i++) {
    if (samples[i]?.tissue !== "ventricular") continue;
    const st = map.samples[i]!;
    if (st.lat >= 1e8) continue;
    const side = sideOf(samples[i]!.canon ?? samples[i]!.pos);
    if (side === "left") {
      l0 = Math.min(l0, st.lat);
      l1 = Math.max(l1, st.lat);
    } else if (side === "right") {
      r0 = Math.min(r0, st.lat);
      r1 = Math.max(r1, st.lat);
    } else {
      s0 = Math.min(s0, st.lat);
      s1 = Math.max(s1, st.lat);
    }
  }
  // If one free wall is missing, fall back to the other / septum
  if (!(l1 > l0)) {
    l0 = Number.isFinite(s0) ? s0 : r0;
    l1 = Number.isFinite(s1) ? s1 : r1;
  }
  if (!(r1 > r0)) {
    r0 = Number.isFinite(s0) ? s0 : l0;
    r1 = Number.isFinite(s1) ? s1 : l1;
  }
  const mid0 = Math.min(l0, r0, Number.isFinite(s0) ? s0 : Infinity);
  const mid1 = Math.max(l1, r1, Number.isFinite(s1) ? s1 : -Infinity);

  for (let i = 0; i < map.samples.length; i++) {
    if (samples[i]?.tissue !== "ventricular") continue;
    const st = map.samples[i]!;
    if (st.lat >= 1e8) continue;
    const conductionLat = st.lat;
    const side = sideOf(samples[i]!.canon ?? samples[i]!.pos);
    const alignedLat =
      side === "left"
        ? remap(conductionLat, l0, l1)
        : side === "right"
          ? remap(conductionLat, r0, r1)
          : remap(conductionLat, mid0, mid1);
    // Sit the sweep on the QRS deflection itself. Order across the wall is kept;
    // the clock is the strip, so the field is on while the tracing is moving.
    st.lat = alignedLat;
    st.recovery = st.lat + st.apd;
  }
  let alignedMin = Infinity;
  let alignedMax = -Infinity;
  for (let i = 0; i < map.samples.length; i++) {
    if (samples[i]?.tissue !== "ventricular") continue;
    const lat = map.samples[i]!.lat;
    if (lat >= 1e8) continue;
    alignedMin = Math.min(alignedMin, lat);
    alignedMax = Math.max(alignedMax, lat);
  }
  map.ventLatMin = Number.isFinite(alignedMin) ? alignedMin : q0;
  map.ventLatMax = Number.isFinite(alignedMax) ? alignedMax : q0 + targetSpan;
  map.qrsFrac = Math.max(targetSpan, map.ventLatMax - map.ventLatMin);
}

/**
 * Ventricular escape on a long strip: the map from a myocardial focus spreads in
 * cycle fractions (~2 s on a 3.3 s loop). Squeeze it into one wide QRS from t0.
 */
function alignFocusLatToWideQrs(
  map: ActivationMapResult,
  samples: { tissue: string }[],
  t0: number,
  span: number,
): void {
  let a0 = Infinity;
  let a1 = -Infinity;
  for (let i = 0; i < map.samples.length; i++) {
    const st = map.samples[i]!;
    if (samples[i]?.tissue !== "ventricular" || st.lat >= 1e8) continue;
    a0 = Math.min(a0, st.lat);
    a1 = Math.max(a1, st.lat);
  }
  if (!(a1 > a0) || a1 - a0 <= span) return;
  for (let i = 0; i < map.samples.length; i++) {
    const st = map.samples[i]!;
    if (samples[i]?.tissue !== "ventricular" || st.lat >= 1e8) continue;
    st.lat = t0 + ((st.lat - a0) / (a1 - a0)) * span;
    st.recovery = st.lat + st.apd;
  }
  map.ventLatMin = t0;
  map.ventLatMax = map.ventLatMin + span;
  map.qrsFrac = span;
}

const HPS_IDS = new Set<SegmentId>(["his", "rbb", "lbb", "lbba", "lbbp", "purkinjeL", "purkinjeR"]);

/**
 * Anatomic ventricles: the muscle is a shell. Activation leaves each conduction
 * fibre when the impulse passes and spreads outward across that shell — a wave
 * radiating from the tree, not a second copy of the fibre direction.
 * Cycle fraction added per unit of distance away from the fibre.
 */
const RADIAL_SPEED = 0.42;
/** Same speed for the part of the wave that then travels along the shell. */
const SHELL_SPEED = 0.38;
/** Ignore a fibre farther than this — it is across the cavity, not this wall. */
const RADIAL_REACH = 0.46;

function radiateFromConduction(
  map: ActivationMapResult,
  samples: { pos: THREE.Vector3; tissue: string; outward: THREE.Vector3 }[],
  probes: PathwayProbePoint[],
  branches: BranchWindow[],
  lesions: Set<SegmentId>,
  curveLayout: PathwayCurveLayout,
  graph: ActivationGraph,
  fascicle: { lafOnly: boolean; lpfOnly: boolean },
): void {
  const wins = new Map<string, { t0: number; t1: number } | null>();
  const windowFor = (id: SegmentId, ci: number) => {
    const key = `${id}:${ci}`;
    if (wins.has(key)) return wins.get(key) ?? null;
    const sched = branches.find(
      (br) => br.id === id && !br.reverse && (br.curveIndex == null || br.curveIndex === ci),
    );
    const win = sched
      ? effectiveImpulseWindow(sched, branches, lesions, ci, undefined, curveLayout)
      : null;
    wins.set(key, win);
    return win;
  };

  type Source = { x: number; y: number; z: number; tFire: number; id: SegmentId; color: number };
  const sources: Source[] = [];
  for (const pr of probes) {
    if (!HPS_IDS.has(pr.segmentId) || lesions.has(pr.segmentId)) continue;
    const ci = pr.curveIndex ?? 0;
    if (pr.segmentId === "purkinjeL") {
      const fan = curveLayout.lvFan(ci);
      if (fascicle.lafOnly && fan === "laf") continue;
      if (fascicle.lpfOnly && fan === "lpf") continue;
    }
    const win = windowFor(pr.segmentId, ci);
    if (!win) continue;
    sources.push({
      x: pr.pos[0]!,
      y: pr.pos[1]!,
      z: pr.pos[2]!,
      tFire: win.t0 + pr.pathU * Math.max(1e-4, win.t1 - win.t0),
      id: pr.segmentId,
      color: pr.color,
    });
  }

  const n = samples.length;
  const lat = new Float64Array(n);
  lat.fill(1e9);
  const dir = samples.map(() => new THREE.Vector3());
  const layOnWall = (i: number, vx: number, vy: number, vz: number) => {
    const nrm = samples[i]!.outward;
    const along = vx * nrm.x + vy * nrm.y + vz * nrm.z;
    const tx = vx - nrm.x * along;
    const ty = vy - nrm.y * along;
    const tz = vz - nrm.z * along;
    const tl = Math.hypot(tx, ty, tz);
    if (tl > 1e-5) {
      dir[i]!.set(tx / tl + nrm.x * 0.22, ty / tl + nrm.y * 0.22, tz / tl + nrm.z * 0.22).normalize();
    } else if (nrm.lengthSq() > 1e-8) {
      dir[i]!.copy(nrm);
    }
  };

  for (let i = 0; i < n; i++) {
    const s = samples[i]!;
    if (s.tissue !== "ventricular") continue;
    let best = 1e9;
    let bx = 0;
    let by = 0;
    let bz = 0;
    let bid: SegmentId = "purkinjeL";
    let bcolor = 0x88f0c0;
    for (const src of sources) {
      const dx = s.pos.x - src.x;
      const dy = s.pos.y - src.y;
      const dz = s.pos.z - src.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist > RADIAL_REACH) continue;
      // The fibre sits inside this wall. A probe on the far side of the cavity
      // points against the outward normal and is not this sample's source.
      const approach = dist > 1e-5 ? (dx * s.outward.x + dy * s.outward.y + dz * s.outward.z) / dist : 1;
      if (approach < -0.2 && dist > 0.1) continue;
      const t = src.tFire + dist * RADIAL_SPEED;
      if (t < best) {
        best = t;
        bx = dx;
        by = dy;
        bz = dz;
        bid = src.id;
        bcolor = src.color;
      }
    }
    if (!(best < 1e8)) continue;
    lat[i] = best;
    const st = map.samples[i]!;
    st.lat = best;
    st.originSegmentId = bid;
    st.originColor = bcolor;
    layOnWall(i, bx, by, bz);
  }

  // Whatever the tree doesn't reach directly, the wave continues across the shell.
  type Heap = { i: number; t: number };
  const heap: Heap[] = [];
  const push = (entry: Heap) => {
    let i = heap.length;
    heap.push(entry);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p]!.t <= entry.t) break;
      heap[i] = heap[p]!;
      i = p;
    }
    heap[i] = entry;
  };
  const pop = (): Heap | undefined => {
    const root = heap[0];
    const last = heap.pop();
    if (!root || !last || heap.length === 0) return root;
    let i = 0;
    while (true) {
      const l = i * 2 + 1;
      if (l >= heap.length) break;
      const r = l + 1;
      const c = r < heap.length && heap[r]!.t < heap[l]!.t ? r : l;
      if (heap[c]!.t >= last.t) break;
      heap[i] = heap[c]!;
      i = c;
    }
    heap[i] = last;
    return root;
  };
  for (let i = 0; i < n; i++) {
    if (lat[i]! < 1e8) push({ i, t: lat[i]! });
  }
  while (heap.length) {
    const entry = pop()!;
    if (entry.t > lat[entry.i]! + 1e-9) continue;
    const neigh = graph.neighbors[entry.i] ?? [];
    const nd = graph.dists[entry.i] ?? [];
    const from = samples[entry.i]!.pos;
    for (let k = 0; k < neigh.length; k++) {
      const j = neigh[k]!;
      if (samples[j]!.tissue !== "ventricular") continue;
      const cand = lat[entry.i]! + nd[k]! * SHELL_SPEED;
      if (cand + 1e-9 >= lat[j]!) continue;
      lat[j] = cand;
      const to = samples[j]!.pos;
      layOnWall(j, to.x - from.x, to.y - from.y, to.z - from.z);
      const st = map.samples[j]!;
      st.lat = cand;
      st.originSegmentId = map.samples[entry.i]!.originSegmentId;
      st.originColor = map.samples[entry.i]!.originColor;
      push({ i: j, t: cand });
    }
  }

  let vmin = Infinity;
  let vmax = -Infinity;
  for (let i = 0; i < n; i++) {
    if (!(lat[i]! < 1e8) || samples[i]!.tissue !== "ventricular") continue;
    const st = map.samples[i]!;
    const apd = st.apd > 0 ? st.apd : 0.26;
    st.apd = apd;
    st.recovery = lat[i]! + apd;
    vmin = Math.min(vmin, lat[i]!);
    vmax = Math.max(vmax, lat[i]!);
  }
  map.waveDir = dir;
  if (vmin < 1e8) {
    map.ventLatMin = vmin;
    map.ventLatMax = vmax;
    map.qrsFrac = Math.max(0.04, vmax - vmin);
  }
}

/**
 * Remap ventricular recovery into the EKG T window (order-preserving).
 * Intact NSR: L and R each map onto the same T window so grey crests together.
 * With complete BBB: one global remap keeps delayed-chamber recovery late.
 */
function alignVentricularRecoveryToT(
  map: ActivationMapResult,
  finding: FindingId,
  samples: { tissue: string; pos: THREE.Vector3; canon?: THREE.Vector3 }[],
  syncChambers: boolean,
  cycleSec = NSR_PAPER_SEC,
): void {
  const { t0: r0Target, t1: r1Target } = tWaveRepolWindow(finding, cycleSec);
  const targetSpan = Math.max(0.12, r1Target - r0Target);

  const sideOf = (pos: THREE.Vector3): "left" | "right" | "septum" => {
    if (Math.abs(pos.x) < 0.08) return "septum";
    return pos.x >= 0 ? "left" : "right";
  };

  const remap = (rec: number, a0: number, a1: number): number => {
    if (!(a1 > a0) || !Number.isFinite(a0)) return r0Target + 0.45 * targetSpan;
    const u = Math.min(1, Math.max(0, (rec - a0) / (a1 - a0)));
    return r0Target + u * targetSpan;
  };

  // Refresh recovery from current LAT+APD first
  for (let i = 0; i < map.samples.length; i++) {
    if (samples[i]?.tissue !== "ventricular") continue;
    const st = map.samples[i]!;
    if (st.lat >= 1e8) continue;
    st.recovery = st.lat + st.apd;
  }

  if (!syncChambers) {
    // Complete BBB: do NOT squash recovery into the T window — late-activated
    // blocked myocardium recovers only after its own (late) depolarization.
    // Tissue that never activates keeps recovery = INF (set in the map builder).
    for (let i = 0; i < map.samples.length; i++) {
      if (samples[i]?.tissue !== "ventricular") continue;
      const st = map.samples[i]!;
      if (st.lat >= 1e8) {
        st.recovery = 1e9;
        continue;
      }
      st.recovery = st.lat + st.apd;
    }
    return;
  }

  let l0 = Infinity;
  let l1 = -Infinity;
  let r0 = Infinity;
  let r1 = -Infinity;
  let s0 = Infinity;
  let s1 = -Infinity;
  for (let i = 0; i < map.samples.length; i++) {
    if (samples[i]?.tissue !== "ventricular") continue;
    const st = map.samples[i]!;
    if (st.lat >= 1e8) continue;
    const side = sideOf(samples[i]!.canon ?? samples[i]!.pos);
    if (side === "left") {
      l0 = Math.min(l0, st.recovery);
      l1 = Math.max(l1, st.recovery);
    } else if (side === "right") {
      r0 = Math.min(r0, st.recovery);
      r1 = Math.max(r1, st.recovery);
    } else {
      s0 = Math.min(s0, st.recovery);
      s1 = Math.max(s1, st.recovery);
    }
  }
  if (!(l1 > l0)) {
    l0 = Number.isFinite(s0) ? s0 : r0;
    l1 = Number.isFinite(s1) ? s1 : r1;
  }
  if (!(r1 > r0)) {
    r0 = Number.isFinite(s0) ? s0 : l0;
    r1 = Number.isFinite(s1) ? s1 : l1;
  }
  const mid0 = Math.min(l0, r0, Number.isFinite(s0) ? s0 : Infinity);
  const mid1 = Math.max(l1, r1, Number.isFinite(s1) ? s1 : -Infinity);

  for (let i = 0; i < map.samples.length; i++) {
    if (samples[i]?.tissue !== "ventricular") continue;
    const st = map.samples[i]!;
    if (st.lat >= 1e8) continue;
    const side = sideOf(samples[i]!.canon ?? samples[i]!.pos);
    if (side === "left") st.recovery = remap(st.recovery, l0, l1);
    else if (side === "right") st.recovery = remap(st.recovery, r0, r1);
    else st.recovery = remap(st.recovery, mid0, mid1);
    st.apd = Math.max(0.08, st.recovery - st.lat);
  }
}

/**
 * Field overlay: follows myocardial LAT on the wall. Also drives contraction.
 */
export function createActivationVectors(
  probes: PathwayProbePoint[],
  layout: HeartStyle = "simplified",
  curveLayout: PathwayCurveLayout = DEFAULT_PATHWAY_CURVE_LAYOUT,
): VectorView {
  const root = new THREE.Group();
  root.name = layout === "anatomic" ? "activationVectorsAnatomic" : "activationVectors";

  const fieldGroup = new THREE.Group();
  fieldGroup.name = "vectorField";
  fieldGroup.visible = false;

  /**
   * The anatomic heart has no valve plane: tissue comes from the chamber a sample
   * sits on and the AV junction is the groove between the meshes. `avPlane` is kept
   * there only for the His corridor position and the base → apex axis.
   */
  const anat = layout === "anatomic";
  const avPlane: FibrousAvPlane =
    anat
      ? anatomicAvPlane()
      : {
          origin: AV_JUNCTION.center.clone(),
          normal: new THREE.Vector3(0, -1, 0),
          hisGap: AV_JUNCTION.hisGap.clone(),
          hisGapR: AV_JUNCTION.hisGapR,
          radius: 0.72,
          center: FIELD_ELLIPSOID.center.clone(),
        };
  /** Ventricular / model centre; field samples point outward from it. */
  const HEART_CENTER = anat ? anatomicResultantOrigin() : avPlane.center.clone();
  const avHisGap = avPlane.hisGap.clone();
  /** Which side of the AV junction a moving impulse is on (+ ventricular, − atrial). */
  const avSideAt = (p: THREE.Vector3): number =>
    anat ? anatomicAvSide(p) : avSignedDistance(avPlane, p);
  /** Simplified heart only: keep field current from crossing the flat fibrous plane. */
  const clampAv = (pos: THREE.Vector3, dir: THREE.Vector3, anterograde = true): THREE.Vector3 =>
    anat ? dir : clampDirToFibrousPlane(avPlane, pos, dir, anterograde);
  const kentInsertAnat = anat
    ? (["left", "right"] as const).map((side) => new THREE.Vector3(...anatomicKentAtrialInsert(side)))
    : [];
  const canonTmp = new THREE.Vector3();

  const insulator = new THREE.Mesh(
    new THREE.RingGeometry(avPlane.radius * 0.22, avPlane.radius, 48),
    new THREE.MeshBasicMaterial({
      color: 0xb0b8c0,
      transparent: true,
      opacity: 0.28,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  insulator.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), avPlane.normal);
  insulator.position.copy(avPlane.origin);
  if (!anat) fieldGroup.add(insulator);

  const hisGap = new THREE.Mesh(
    new THREE.SphereGeometry(0.055, 12, 10),
    new THREE.MeshBasicMaterial({
      color: 0xff5e6c,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
    }),
  );
  hisGap.position.copy(avHisGap);
  if (!anat) fieldGroup.add(hisGap);

  const FOCUS_POOL = 4;
  const focusMarkers: THREE.Mesh[] = [];
  const focusRings: THREE.Mesh[] = [];
  for (let i = 0; i < FOCUS_POOL; i++) {
    const focusMarker = new THREE.Mesh(
      new THREE.SphereGeometry(0.045, 14, 12),
      new THREE.MeshBasicMaterial({
        color: 0xff8844,
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
      }),
    );
    focusMarker.visible = false;
    focusMarker.name = `myocardialFocus${i}`;
    fieldGroup.add(focusMarker);
    focusMarkers.push(focusMarker);

    const focusRing = new THREE.Mesh(
      new THREE.RingGeometry(0.06, 0.11, 40),
      new THREE.MeshBasicMaterial({
        color: 0xff8844,
        transparent: true,
        opacity: 0.7,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    focusRing.visible = false;
    fieldGroup.add(focusRing);
    focusRings.push(focusRing);
  }
  const focusRingQuat = new THREE.Quaternion();
  const focusRingZ = new THREE.Vector3(0, 0, 1);

  const probePos = probes.map((p) => new THREE.Vector3(...p.pos));
  const probeTan = probes.map((p) => new THREE.Vector3(...p.tangent).normalize());
  const samples: FieldSample[] = [];

  const branchMeta = new Map<SegmentId, { group: string; t0: number; t1: number }>();
  for (const b of branchesForFinding("nsr")) {
    const prev = branchMeta.get(b.id);
    if (!prev) branchMeta.set(b.id, { group: b.group, t0: b.t0, t1: b.t1 });
    else {
      branchMeta.set(b.id, {
        group: b.group,
        t0: Math.min(prev.t0, b.t0),
        t1: Math.max(prev.t1, b.t1),
      });
    }
  }

  function nearestProbe(pos: THREE.Vector3, tissue: "atrial" | "ventricular", cx = pos.x) {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < probes.length; i++) {
      const id = probes[i]!.segmentId;
      // Kent tracts stay out of resting nearest-bind — otherwise atria light purple in NSR.
      if (id === "accessory" || id === "accessoryR") continue;
      if (tissue === "atrial") {
        // Yellow atrial myocardium field — SA / internodal only (not His/AV red–orange)
        if (id !== "sa" && id !== "internodal" && id !== "flutter" && id !== "myocardiumA") continue;
      } else {
        const atrialSeg =
          id === "sa" ||
          id === "internodal" ||
          id === "flutter" ||
          id === "av" ||
          id === "avnrtSlow" ||
          id === "avnrtFast" ||
          id === "myocardiumA";
        if (atrialSeg) continue;
      }
      const d0 = pos.distanceToSquared(probePos[i]!);
      // Prefer left HPS for LV wall binding so green owns the LV
      let d = d0;
      if (tissue === "ventricular") {
        if (isLeftHpsId(id)) d *= 0.55;
        else if (isRightHpsId(id)) d *= 1.45;
        // Hard: never bind LV free wall to right HPS or RV to left HPS
        if (cx > 0.12 && isRightHpsId(id)) d *= 8;
        if (cx < -0.12 && isLeftHpsId(id)) d *= 8;
      }
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return { idx: best, dist: Math.sqrt(bestD) };
  }

  const minSep2 = layout === "anatomic" ? 0.034 * 0.034 : 0.048 * 0.048;
  const pushFieldSample = (
    x: number,
    y: number,
    z: number,
    tissueHint?: FieldSample["tissue"],
    outwardHint?: THREE.Vector3,
    septalHint?: boolean,
  ) => {
    const probeTmp = new THREE.Vector3(x, y, z);
    // Anatomic: the chamber decides the tissue, so the side is simply ± 1.
    const side = anat
      ? tissueHint === "atrial"
        ? -1
        : 1
      : avSignedDistance(avPlane, probeTmp);
    const septal = septalHint === true || (layout === "simplified" && inSeptum([x, y, z]));
    if (layout === "simplified") {
      const n2 = ellipsoidNorm2([x, y, z]);
      const inShell = n2 >= FIELD_ELLIPSOID.innerLimit && n2 <= FIELD_ELLIPSOID.outerLimit;
      if (!septal && !inShell) return;
    }

    const inInsulator =
      !septal &&
      !tissueHint &&
      Math.abs(side) < 0.07 &&
      !avNearHis(avPlane, probeTmp, avPlane.hisGapR);
    const tissue: FieldSample["tissue"] = tissueHint
      ? tissueHint
      : inInsulator
        ? "insulator"
        : side > 0
          ? "ventricular"
          : "atrial";

    // Thin skip only right under the fibrous plane on free wall — keep basal
    // ventricular field so arrows fill up toward the AV groove. Insulator samples
    // on the plane itself are kept (grey AV-plane markers).
    if (
      layout === "simplified" &&
      tissue === "ventricular" &&
      !septal &&
      side < 0.08
    ) {
      return;
    }

    const probe = new THREE.Vector3(x, y, z);
    for (const s of samples) {
      if (s.pos.distanceToSquared(probe) < minSep2) return;
    }

    const pos = probe;
    const arrow = makeArrow(0x3db8c8, 0.14);
    arrow.visible = false;
    fieldGroup.add(arrow);
    const ball = new THREE.Mesh(
      new THREE.SphereGeometry(0.028, 8, 6),
      new THREE.MeshBasicMaterial({
        color: 0x88f0c0,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      }),
    );
    ball.visible = false;
    ball.position.copy(pos);
    fieldGroup.add(ball);

    const outward =
      outwardHint?.clone().normalize() ??
      (layout === "anatomic"
        ? pos.clone().sub(HEART_CENTER)
        : ellipsoidNormal(pos));
    if (outward.lengthSq() < 1e-10) outward.set(0, 1, 0);
    else outward.normalize();

    if (tissue === "insulator") {
      // AV fibrous plane markers — dots only, never up-arrows (insulator has no current)
      samples.push({
        pos,
        tissue,
        nearestId: "his",
        nearestColor: 0x9aa4ae,
        dir: new THREE.Vector3(1, 0, 0),
        dirSmooth: new THREE.Vector3(1, 0, 0),
        pathU: 0,
        pathDist: 99,
        actTime: 99,
        arrow,
        ball,
        glow: 0,
        pvcBlend: 0,
        colorSmooth: new THREE.Color(0x9aa4ae),
        outward,
        septal,
        canon: pos,
        avSide: side,
        kentCross: false,
        atrialLatch: Number.NaN,
        atrialColor: 0x9aa4ae,
      });
      return;
    }

    const canon = anat ? anatomicCanonical(pos) : pos;
    const { idx, dist } = nearestProbe(
      pos,
      tissue === "atrial" ? "atrial" : "ventricular",
      canon.x,
    );
    const pr = probes[idx]!;
    const kentCross = anat
      ? kentInsertAnat.some((k) => k.distanceToSquared(pos) < 0.3 * 0.3)
      : nearKentAvCross(pos, pr.segmentId, avPlane);
    const tangent = probeTan[idx]!.clone();
    // Ventricular free-wall: keep pathway tangent only — an outward probe→sample
    // blend made arrows look radial / disorganized on the shell.
    const dir = tangent.clone();
    if (tissue !== "ventricular" || septal) {
      const fromProbe = pos.clone().sub(probePos[idx]!);
      if (fromProbe.lengthSq() > 1e-8) {
        fromProbe.normalize();
        dir.multiplyScalar(0.85).addScaledVector(fromProbe, 0.15);
      }
    }
    if (dir.lengthSq() < 1e-6) dir.copy(tangent);
    else dir.normalize();
    if (!septal && outward.lengthSq() > 1e-10) {
      dir.addScaledVector(outward, -dir.dot(outward));
      if (dir.lengthSq() > 1e-10) dir.normalize();
    }

    const pathTime = pr.enterT + (pr.exitT - pr.enterT) * pr.pathU;
    samples.push({
      pos,
      tissue,
      nearestId: pr.segmentId,
      nearestColor: pr.color,
      dir,
      dirSmooth: dir.clone(),
      pathU: pr.pathU,
      pathDist: dist,
      actTime: pathTime + dist * 0.42,
      arrow,
      ball,
      glow: 0,
      pvcBlend: 0,
      colorSmooth: new THREE.Color(pr.color),
      outward,
      septal,
      canon,
      avSide: side,
      kentCross,
      atrialLatch: Number.NaN,
      atrialColor: pr.color,
    });
  };

  if (anat) {
    // Chamber walls only — no valve plane, no insulator markers.
    for (const s of anatomicFieldSeeds()) {
      pushFieldSample(
        s.x,
        s.y,
        s.z,
        s.atrial ? "atrial" : "ventricular",
        new THREE.Vector3(s.nx, s.ny, s.nz),
        s.septal,
      );
    }
  } else {
  // Free-wall shell: fine angular lattice on mid-wall depths.
  // One coherent surface family (not epi/endo extremes fighting each other).
  {
    const { center, radius, innerLimit, outerLimit } = FIELD_ELLIPSOID;
    const depthFracs = [0.42, 0.72];
    const nLat = 18;
    for (let iLat = 0; iLat < nLat; iLat++) {
      const lat = -Math.PI * 0.5 + ((iLat + 0.5) / nLat) * Math.PI;
      const cosLat = Math.cos(lat);
      const sinLat = Math.sin(lat);
      const nLon = Math.max(12, Math.round(14 + 16 * Math.abs(cosLat)));
      for (let iLon = 0; iLon < nLon; iLon++) {
        const lon = ((iLon + 0.5) / nLon) * Math.PI * 2;
        const ux = cosLat * Math.cos(lon);
        const uy = sinLat;
        const uz = cosLat * Math.sin(lon);
        for (const df of depthFracs) {
          const n2 = innerLimit + df * (outerLimit - innerLimit);
          const s = Math.sqrt(n2);
          const x = center.x + ux * s * radius.x;
          const y = center.y + uy * s * radius.y;
          const z = center.z + uz * s * radius.z;
          if (inSeptum([x, y, z])) continue;
          pushFieldSample(x, y, z);
        }
      }
    }
  }

  // Septum: polar rings in the hourglass plane (wraps rim + faces)
  {
    const { center, normal, longAxis, shortAxis } = SEPTUM_WALL;
    const faces: Array<-1 | 0 | 1> = [-1, 0, 1];
    const nRho = 9;
    for (let ir = 0; ir < nRho; ir++) {
      const rho = 0.08 + (ir / Math.max(1, nRho - 1)) * 0.82;
      const nAng = Math.max(10, Math.round(10 + 20 * rho));
      for (let ia = 0; ia < nAng; ia++) {
        const ang = ((ia + 0.5) / nAng) * Math.PI * 2;
        const cu = Math.cos(ang);
        const sv = Math.sin(ang);
        const seed = new THREE.Vector3()
          .copy(center)
          .addScaledVector(longAxis, cu * rho * 0.7)
          .addScaledVector(shortAxis, sv * rho * 0.7);
        for (const face of faces) {
          if (rho > 0.72 && face === 0) continue;
          if (rho < 0.2 && face !== 0 && ir % 2 === 1) continue;
          const [x, y, z] = projectOntoSeptum([seed.x, seed.y, seed.z], face);
          if (!inSeptum([x, y, z])) continue;
          pushFieldSample(x, y, z);
        }
      }
    }
    // Rim annulus + shell neighbors so septum↔free-wall flow is continuous
    for (let ia = 0; ia < 26; ia++) {
      const ang = ((ia + 0.5) / 26) * Math.PI * 2;
      const seed = new THREE.Vector3()
        .copy(center)
        .addScaledVector(longAxis, Math.cos(ang) * 0.85)
        .addScaledVector(shortAxis, Math.sin(ang) * 0.85);
      for (const face of [-1, 1] as const) {
        const [x, y, z] = projectOntoSeptum([seed.x, seed.y, seed.z], face);
        pushFieldSample(x, y, z);
      }
      const [sx, sy, sz] = projectOntoMyocardialShell([
        seed.x + normal.x * 0.12,
        seed.y + normal.y * 0.12,
        seed.z + normal.z * 0.12,
      ]);
      if (!inSeptum([sx, sy, sz])) pushFieldSample(sx, sy, sz);
    }
  }

  // AV fibrous groove: sparse insulator dots on the plane (no arrows) + atrial
  // and ventricular vestibules so the field climbs all the way to the base.
  {
    const { center, radius, innerLimit, outerLimit } = FIELD_ELLIPSOID;
    const py = AV_JUNCTION.planeY;
    for (let i = 0; i < 36; i++) {
      const ang = ((i + 0.5) / 36) * Math.PI * 2;
      const ux = Math.cos(ang);
      const uz = Math.sin(ang);
      for (const df of [0.45, 0.78]) {
        const n2 = innerLimit + df * (outerLimit - innerLimit);
        const s = Math.sqrt(n2);
        let uy = (py - center.y) / (s * radius.y);
        if (Math.abs(uy) > 0.92) continue;
        const horiz = Math.sqrt(Math.max(0, 1 - uy * uy));
        const x = center.x + ux * horiz * s * radius.x;
        const z = center.z + uz * horiz * s * radius.z;
        if (inSeptum([x, py, z])) continue;
        // Exact plane → insulator dots (complete ring)
        pushFieldSample(x, py, z);
        // Ventricular basal vestibule just inferior (field fills up to the groove)
        const [vx, vy, vz] = projectOntoMyocardialShell([x, py - 0.14, z]);
        if (vy <= py - 0.06) pushFieldSample(vx, vy, vz);
        // Atrial basal ring just superior
        const [ax, ay, az] = projectOntoMyocardialShell([x, py + 0.12, z]);
        if (ay >= py + 0.04) pushFieldSample(ax, ay, az);
      }
    }
    // Extra atrial samples near LA / pulmonary veins so AFib pink wavefronts have
    // field arrows to travel across (posterior-superior left atrium).
    for (let iLat = 0; iLat < 8; iLat++) {
      const lat = Math.PI * 0.08 + ((iLat + 0.5) / 8) * Math.PI * 0.42;
      const cosLat = Math.cos(lat);
      const sinLat = Math.sin(lat);
      const nLon = 10;
      for (let iLon = 0; iLon < nLon; iLon++) {
        const lon = -Math.PI * 0.15 + ((iLon + 0.5) / nLon) * Math.PI * 0.85;
        const ux = cosLat * Math.cos(lon);
        const uy = sinLat;
        const uz = cosLat * Math.sin(lon);
        if (ux < 0.05 || uy < 0.05) continue;
        for (const df of [0.35, 0.62, 0.85]) {
          const n2 = innerLimit + df * (outerLimit - innerLimit);
          const s = Math.sqrt(n2);
          const x = center.x + ux * s * radius.x;
          const y = center.y + uy * s * radius.y;
          const z = center.z + uz * s * radius.z;
          if (y < AV_JUNCTION.planeY + 0.03) continue;
          if (inSeptum([x, y, z])) continue;
          pushFieldSample(x, y, z);
        }
      }
    }
    // Extra RA samples around the CTI / tricuspid annulus so flutter grey loop
    // has a continuous field shell (lateral → medial isthmus → septum → roof).
    for (let i = 0; i < 28; i++) {
      const u = (i + 0.5) / 28;
      const ang = -0.35 + u * (Math.PI * 1.55);
      const ux = -Math.abs(Math.cos(ang));
      const uz = Math.sin(ang) * 0.85;
      const uy = 0.08 + 0.55 * Math.sin(u * Math.PI);
      for (const df of [0.4, 0.68, 0.9]) {
        const n2 = innerLimit + df * (outerLimit - innerLimit);
        const s = Math.sqrt(n2);
        const horiz = Math.sqrt(Math.max(0, 1 - uy * uy * 0.35));
        const x = center.x + ux * horiz * s * radius.x * 0.92;
        const y = center.y + uy * s * radius.y;
        const z = center.z + uz * horiz * s * radius.z;
        if (y < AV_JUNCTION.planeY - 0.02) continue;
        if (x > 0.12) continue;
        if (inSeptum([x, y, z])) continue;
        pushFieldSample(x, y, z);
      }
    }
  }
  } // ellipsoid field layout

  root.add(fieldGroup);

  /**
   * Continuous activation blanket: translucent overlays that share the chamber
   * geometry. Each vertex blends nearby field samples so the covered region
   * grows as one sheet across the wall, not as separate discs.
   */
  type BlanketMesh = {
    mesh: THREE.Mesh;
    act: Float32Array;
    color: Float32Array;
    nearest: Int32Array;
    weights: Float32Array;
    /** 0 on non-myocardium (e.g. RA caval stubs); 1 elsewhere. */
    mask: Float32Array;
    k: number;
  };
  const blanketMeshes: BlanketMesh[] = [];
  const blanketMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: `
      attribute float act;
      attribute vec3 blanketColor;
      varying float vAct;
      varying vec3 vColor;
      void main() {
        vAct = act;
        vColor = blanketColor;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying float vAct;
      varying vec3 vColor;
      void main() {
        float a = smoothstep(0.04, 0.22, vAct) * 0.82;
        if (a < 0.03) discard;
        float rim = smoothstep(0.35, 0.95, vAct);
        vec3 lit = mix(vColor, vec3(1.0, 0.97, 0.9), 0.18 * rim);
        gl_FragColor = vec4(lit, a * (0.55 + 0.45 * rim));
      }
    `,
  });
  const BLANKET_K = 5;
  const blanketSigma = anat ? 0.13 : 0.11;
  const blanketNames = anat
    ? new Set(["lv", "rv", "la", "ra"])
    : new Set(["heartBody", "ivSeptum"]);

  function bindFieldShell(shell: THREE.Object3D) {
    for (const b of blanketMeshes) {
      b.mesh.parent?.remove(b.mesh);
    }
    blanketMeshes.length = 0;
    if (samples.length < 1) return;
    root.updateWorldMatrix(true, true);
    shell.updateWorldMatrix(true, true);
    const rootWorld = root.matrixWorld;
    const local = new THREE.Vector3();
    const sampleLocal = new THREE.Vector3();
    const toMesh = new THREE.Matrix4();
    const dists = new Float64Array(BLANKET_K);

    shell.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || !blanketNames.has(obj.name)) return;
      const geo = obj.geometry;
      const posAttr = geo.getAttribute("position");
      if (!(posAttr instanceof THREE.BufferAttribute)) return;
      obj.updateWorldMatrix(true, false);
      // Field samples live in the vectors root; vertices are in this mesh's local frame.
      toMesh.copy(obj.matrixWorld).invert().multiply(rootWorld);
      // Scale σ into this mesh's local units (ellipsoid body is a unit sphere).
      const sx = obj.scale.x || 1;
      const sigma = blanketSigma / Math.max(0.2, Math.abs(sx));
      const inv2 = 1 / (2 * sigma * sigma);
      const nVert = posAttr.count;
      const act = new Float32Array(nVert);
      const color = new Float32Array(nVert * 3);
      const nearest = new Int32Array(nVert * BLANKET_K);
      const weights = new Float32Array(nVert * BLANKET_K);
      const mask = new Float32Array(nVert);
      const sheetTissue = obj.name === "la" || obj.name === "ra" ? "atrial" : "ventricular";
      const skipCaval = obj.name === "ra";
      const skipVesselMouth = obj.name === "rv" || obj.name === "lv";
      for (let i = 0; i < nVert; i++) {
        local.fromBufferAttribute(posAttr, i);
        // Rest-pose: caval stubs / PA–aorta mouths must not light with the wall wave.
        const vesselMouth = skipVesselMouth && isNearGreatVessel(local.x, local.y, local.z);
        mask[i] = vesselMouth ? 0 : skipCaval ? raCavalFreedom(local.x, local.y, local.z) : 1;
        if (mask[i]! < 0.02) mask[i] = 0;
        for (let k = 0; k < BLANKET_K; k++) {
          dists[k] = Infinity;
          nearest[i * BLANKET_K + k] = 0;
          weights[i * BLANKET_K + k] = 0;
        }
        if (mask[i] === 0) continue;
        for (let si = 0; si < samples.length; si++) {
          // The AV ring insulates: a chamber's sheet only reads its own muscle.
          if (samples[si]!.tissue !== sheetTissue) continue;
          sampleLocal.copy(samples[si]!.pos).applyMatrix4(toMesh);
          const d = local.distanceToSquared(sampleLocal);
          let place = BLANKET_K - 1;
          if (d >= dists[place]!) continue;
          while (place > 0 && d < dists[place - 1]!) {
            dists[place] = dists[place - 1]!;
            nearest[i * BLANKET_K + place] = nearest[i * BLANKET_K + place - 1]!;
            place--;
          }
          dists[place] = d;
          nearest[i * BLANKET_K + place] = si;
        }
        for (let k = 0; k < BLANKET_K; k++) {
          const d = dists[k]!;
          weights[i * BLANKET_K + k] = Number.isFinite(d) ? Math.exp(-d * inv2) : 0;
        }
      }
      geo.setAttribute("act", new THREE.BufferAttribute(act, 1));
      geo.setAttribute("blanketColor", new THREE.BufferAttribute(color, 3));
      const overlay = new THREE.Mesh(geo, blanketMat);
      overlay.name = `blanket-${obj.name}`;
      overlay.renderOrder = 3;
      overlay.frustumCulled = false;
      overlay.visible = false;
      // Same parent and transform as the chamber so shared geometry rides the beat.
      obj.parent?.add(overlay);
      overlay.position.copy(obj.position);
      overlay.quaternion.copy(obj.quaternion);
      overlay.scale.copy(obj.scale);
      // Sit just outside the wall so the sheet reads on top of the muscle.
      overlay.scale.multiplyScalar(1.012);
      blanketMeshes.push({ mesh: overlay, act, color, nearest, weights, mask, k: BLANKET_K });
    });
  }

  function paintBlanket() {
    const on = fieldGroup.visible;
    for (const b of blanketMeshes) {
      b.mesh.visible = on;
      if (!on) continue;
      const { act, color, nearest, weights, mask, k } = b;
      const nVert = act.length;
      for (let i = 0; i < nVert; i++) {
        if (mask[i] === 0) {
          act[i] = 0;
          continue;
        }
        let a = 0;
        let cr = 0;
        let cg = 0;
        let cb = 0;
        let wSum = 0;
        for (let j = 0; j < k; j++) {
          const si = nearest[i * k + j]!;
          const w = weights[i * k + j]!;
          if (w < 1e-5) continue;
          const s = samples[si]!;
          const glow = s.glow;
          if (glow * w > a) a = glow * w;
          const cw = w * Math.max(0.05, glow);
          cr += s.colorSmooth.r * cw;
          cg += s.colorSmooth.g * cw;
          cb += s.colorSmooth.b * cw;
          wSum += cw;
        }
        act[i] = a * mask[i]!;
        if (wSum > 1e-6) {
          color[i * 3] = cr / wSum;
          color[i * 3 + 1] = cg / wSum;
          color[i * 3 + 2] = cb / wSum;
        } else {
          color[i * 3] = 0.2;
          color[i * 3 + 1] = 0.55;
          color[i * 3 + 2] = 0.7;
        }
      }
      const actAttr = b.mesh.geometry.getAttribute("act");
      const colAttr = b.mesh.geometry.getAttribute("blanketColor");
      if (actAttr) actAttr.needsUpdate = true;
      if (colAttr) colAttr.needsUpdate = true;
    }
  }

  // Anatomic samples carry their own wall axis, septal flag and chamber-relative
  // position; the simplified heart derives all three from the ellipsoid.
  const sampleInputs = samples.map((s) =>
    anat
      ? { pos: s.pos, tissue: s.tissue, outward: s.outward, septal: s.septal === true, canon: s.canon }
      : { pos: s.pos, tissue: s.tissue },
  );
  const activationGraph: ActivationGraph = anat
    ? buildActivationGraph(sampleInputs, 1.15, {
        // Atria and ventricles are already separate tissues on the graph.
        crosses: () => false,
        distance: (a, b) => a.distanceTo(b),
      })
    : buildActivationGraph(sampleInputs);
  /** Chamber-relative x of each pathway probe (seed selection by ventricle). */
  const probeCx = probes.map((p, i) => (anat ? anatomicCanonical(probePos[i]!, canonTmp).x : p.pos[0]!));
  const focusDistanceCache = new Map<string, Float32Array>();
  const distancesFromFocus = (pos: THREE.Vector3): Float32Array => {
    const key = `${pos.x.toFixed(4)},${pos.y.toFixed(4)},${pos.z.toFixed(4)}`;
    const hit = focusDistanceCache.get(key);
    if (hit) return hit;
    const values = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      values[i] =
        layout === "anatomic"
          ? pos.distanceTo(samples[i]!.pos)
          : myocardialTravelDistance(pos, samples[i]!.pos);
    }
    focusDistanceCache.set(key, values);
    return values;
  };
  /**
   * Pacing / ectopy sites are authored for the simplified heart. On the anatomic
   * heart they are re-seated on the real chamber by name (RV apex, LSPV, …).
   */
  const anatomicFocusCache = new Map<string, THREE.Vector3>();
  const anatomicFocusPos = (f: MyocardialFocusOpts): THREE.Vector3 => {
    const tissue = f.tissue ?? "ventricular";
    const key = `${f.label ?? ""}|${tissue}|${f.pos[0].toFixed(3)},${f.pos[1].toFixed(3)},${f.pos[2].toFixed(3)}`;
    let hit = anatomicFocusCache.get(key);
    if (!hit) {
      hit = new THREE.Vector3(...anatomicFocusPosition(f.label, tissue, f.pos));
      anatomicFocusCache.set(key, hit);
    }
    return hit;
  };
  /** Wall axis of the field sample nearest a point (focus marker orientation). */
  const nearestSampleOutward = (p: THREE.Vector3): THREE.Vector3 => {
    let best: FieldSample | null = null;
    let bestD = Infinity;
    for (const s of samples) {
      const d = s.pos.distanceToSquared(p);
      if (d < bestD) {
        bestD = d;
        best = s;
      }
    }
    return best ? best.outward.clone() : new THREE.Vector3(0, 1, 0);
  };
  // Multi-beat PAC/PVC/AFib loops revisit a small set of seed configurations.
  // Retain those maps instead of rebuilding Dijkstra whenever the active beat changes.
  const activationMapCache = new Map<string, ActivationMapResult>();
  const ACTIVATION_MAP_CACHE_LIMIT = 10;

  const tmpToFront = new THREE.Vector3();
  const tmpOutward = new THREE.Vector3();
  const tmpPathDir = new THREE.Vector3();
  const tmpFieldAcc = new THREE.Vector3();
  const tmpContribDir = new THREE.Vector3();
  const tmpFocusDir = new THREE.Vector3();
  const tmpWaveColor = new THREE.Color();
  const tmpEctopyColor = new THREE.Color();
  /** Latest ventricular LAT span (cycle fraction) from activation map */
  let lastQrsFrac = 0.12;
  const passiveEngage = { left: 0, right: 0, laf: 0, lpf: 0 };
  /** Electromechanical drive — same bead/field activation the overlays use. */
  let mechAtrial = 0;
  let mechVentricular = 0;

  function isVentFrontId(id: SegmentId): boolean {
    return (
      id === "his" ||
      id === "rbb" ||
      id === "lbb" ||
      id === "lbba" ||
      id === "lbbp" ||
      id === "purkinjeR" ||
      id === "purkinjeL" ||
      id === "myocardiumV" ||
      id === "accessory" ||
      id === "accessoryR"
    );
  }

  /**
   * Contraction drive from live beads + cycle phase + optional field averages.
   * Phase envelopes keep systole through ST and ease off across T (EM coupling).
   */
  function applyMechDrive(
    opts: { mark: CycleMark; fronts?: ActiveFront[]; finding?: FindingId; tCycle?: number },
    fieldAvg: { atrial: number; ventricular: number },
    /** Paced: whether each chamber's lead has captured yet this beat. */
    paceCaptured?: { atrial: boolean; ventricular: boolean },
  ) {
    let aFront = 0;
    let vFront = 0;
    // A paced chamber contracts only after its lead captures it — not on the
    // spike's strip window or on beads passing through.
    for (const f of paceCaptured ? [] : opts.fronts ?? []) {
      const p = 0.2 + 0.8 * Math.min(1, Math.max(0, f.progress));
      if (isAtrialFrontId(f.id)) aFront = Math.max(aFront, 0.85);
      else if (isVentFrontId(f.id)) vFront = Math.max(vFront, p);
    }
    const mark = opts.mark;
    let aPhase = 0;
    let vPhase = 0;
    if (mark === "P") aPhase = 0.85;
    else if (mark === "PR") aPhase = 0.4;
    else if (mark === "QRS") {
      vPhase = 0.7 + 0.3 * Math.min(1, vFront || 0.5);
      aPhase = 0.08;
    } else if (mark === "ST") {
      vPhase = 0.92; // mechanical systole peaks after electrical QRS
      aPhase = 0;
    } else if (mark === "T") {
      vPhase = 0.55; // relaxes across T with the recovery field
      aPhase = 0;
    }
    if (paceCaptured && !paceCaptured.atrial) aPhase = 0;
    if (paceCaptured && !paceCaptured.ventricular) vPhase = 0;
    if (opts.finding === "afib") aPhase = Math.max(aPhase, 0.45);
    if (opts.finding === "vfCoarse" || opts.finding === "vfFine") vPhase = Math.max(vPhase, 0.55);

    const aTarget = Math.min(1, Math.max(aFront, aPhase, fieldAvg.atrial * 1.15));
    const vTarget = Math.min(1, Math.max(vFront, vPhase, fieldAvg.ventricular * 1.15));
    // Smooth — fade in/out with the cycle, never snap.
    mechAtrial += (aTarget - mechAtrial) * 0.28;
    mechVentricular += (vTarget - mechVentricular) * 0.22;
    if (mechAtrial < 0.01) mechAtrial = 0;
    if (mechVentricular < 0.01) mechVentricular = 0;
  }

/** Focus marker flash: near-instant rise at the fire time, then a smooth decay. */
function fireEnvelope(u: number): number {
  const x = Math.min(1, Math.max(0, u));
  const attack = 0.12;
  if (x < attack) {
    const k = x / attack;
    return k * k * (3 - 2 * k);
  }
  const d = (x - attack) / (1 - attack);
  return (1 - d) * (1 - d);
}

/**
 * Secondary T-wave changes: recovery vector opposite the QRS (discordant).
 * Normal myocardium: recovery follows activation order → T roughly concordant.
 */
function isDiscordantRepol(finding: FindingId): boolean {
  switch (finding) {
    case "lbbb":
    case "rbbb":
    case "rbbbLafb":
    case "rbbbLpfb":
    case "pac":
    case "pvc":
    case "vt":
    case "vtMonoLbbb":
    case "vtMonoRbbb":
    case "vtPoly":
    case "torsades":
    case "vfCoarse":
    case "vfFine":
    case "pacedVentricular":
    case "pacedDual":
    case "pacedRvSeptal":
    case "pacedRvot":
    case "pacedBiv":
    case "av3":
    case "avrtAntiLeft":
    case "avrtAntiRight":
    case "sgarbossa":
      return true;
    default:
      return false;
  }
}

/** ECG-effective recovery polarity vs local depolarization direction — unused for field physics. */
function _repolFlipsDepolUnused(finding: FindingId, mark: CycleMark): boolean {
  return (mark === "T" || mark === "ST") && isDiscordantRepol(finding);
}
void _repolFlipsDepolUnused;

  function updatePhysiologic(opts: {
    mark: CycleMark;
    active: SegmentId[];
    finding: FindingId;
    tCycle: number;
    cycleSec?: number;
    leads?: Partial<Record<LeadId, number>>;
    branches?: BranchWindow[];
    fronts?: ActiveFront[];
    ectopyFocus?: MyocardialFocusOpts | MyocardialFocusOpts[] | null;
    preExcitation?: PreExcitationOpts | null;
    lesionIds?: SegmentId[];
  }) {
    const t = ((opts.tCycle % 1) + 1) % 1;
    const cycleSec = Math.max(0.25, opts.cycleSec ?? 0.86);
    const arrowDelayFrac = ARROW_AFTER_DEPOL_SEC / cycleSec;
    const branches =
      opts.branches ??
      scaleIfNsrPaper(opts.finding, branchesForFinding(opts.finding), cycleSec);
    const lesions = new Set(opts.lesionIds ?? []);
    const pathwayHoldScale = Math.min(1, 0.86 / cycleSec);
    const liveSegments = new Set<SegmentId>();
    const liveGroups = new Set(groupsForMark(opts.mark));
    for (const b of branches) {
      if (lesions.has(b.id)) continue;
      const win = effectiveImpulseWindow(
        b,
        branches,
        lesions,
        b.curveIndex,
        undefined,
        curveLayout,
      );
      if (!win) continue;
      // Grace past t1 so handoffs don't drop liveSegments and kill the field
      const hold =
        b.id === "purkinjeL" || b.id === "purkinjeR"
          ? 0.14
          : b.id === "avnrtSlow" ||
              b.id === "avnrtFast" ||
              b.id === "accessory" ||
              b.id === "accessoryR"
            ? 0.1
            : 0.06;
      if (t >= win.t0 && t <= win.t1 + hold * pathwayHoldScale) {
        liveSegments.add(b.id);
      }
    }
    // Also trust EKG active set — but never re-light lesioned tracts
    for (const id of opts.active) {
      if (!lesions.has(id)) liveSegments.add(id);
    }
    const isAfib = opts.finding === "afib";
    const isFlutter = opts.finding === "aflutterCcw" || opts.finding === "aflutterCw";
    const isAvrt =
      opts.finding === "avrtOrthoLeft" ||
      opts.finding === "avrtOrthoRight" ||
      opts.finding === "avrtAntiLeft" ||
      opts.finding === "avrtAntiRight";
    const isAvnrt =
      opts.finding === "avnrtTypical" || opts.finding === "avnrtAtypical";
    const isReentry = isAvrt || isAvnrt;
    const isPaced = opts.finding.startsWith("paced");
    const ventricularPaced = isPaced && opts.finding !== "pacedAtrial";
    const isVf = opts.finding === "vfCoarse" || opts.finding === "vfFine";
    const longCycle = (opts.cycleSec ?? 1) > 1.6;
    // AFib f-waves / CTI flutter never idle — keep atrial group eligible under every EKG mark
    if (isAfib || isFlutter) {
      liveGroups.add("atrial");
      liveSegments.add("internodal");
      liveSegments.add("myocardiumA");
      if (isFlutter) liveSegments.add("flutter");
    }
    // Reentry: keep loop + atrial groups eligible across QRS/ST/T (P-on-T / Kent echo)
    if (isAvnrt) {
      liveGroups.add("avnrt");
      liveGroups.add("atrial");
      liveGroups.add("pacemaker");
    }
    if (isAvrt) {
      liveGroups.add("accessory");
      liveGroups.add("atrial");
    }

    // Accessory pathway live → atrial field may cross the AV plane (Kent)
    // Only while Kent is actually firing — not for the entire AVRT finding.
    const accessoryLive =
      liveSegments.has("accessory") ||
      liveSegments.has("accessoryR") ||
      !!opts.preExcitation;
    // AV node / His activating → field may enter the penetration corridor only
    const avNodeLive =
      liveSegments.has("av") ||
      liveSegments.has("his") ||
      opts.mark === "PR" ||
      (opts.mark === "QRS" && (opts.active.includes("av") || opts.active.includes("his")));

    // Precompute live fronts for spreading field shells (all rhythms)
    const fieldFronts: {
      pos: THREE.Vector3;
      dir: THREE.Vector3;
      id: SegmentId;
      color: number;
      atrial: boolean;
      progress: number;
      reverse: boolean;
    }[] = [];
    for (const f of opts.fronts ?? []) {
      const atrial =
        f.id === "sa" ||
        f.id === "internodal" ||
        f.id === "flutter" ||
        f.id === "myocardiumA" ||
        f.id === "avnrtSlow" ||
        f.id === "avnrtFast";
      fieldFronts.push({
        pos: new THREE.Vector3(...f.pos),
        dir: new THREE.Vector3(...f.dir).normalize(),
        id: f.id,
        color: f.color || SEGMENT_FIELD_COLOR[f.id] || 0x889098,
        atrial,
        progress: f.progress,
        reverse: !!f.reverse,
      });
    }
    const liveHisFront = fieldFronts.find((f) => f.id === "his");
    /** Kent front has reached / is traveling on the atrial side of the AV plane. */
    const kentAtrialFronts = fieldFronts.filter((f) => {
      if (f.id !== "accessory" && f.id !== "accessoryR") return false;
      // Orthodromic reverse: purple climbs with the front (mitral groove → atrium)
      if (f.reverse) return f.progress > 0.22;
      // Antidromic atrial corridor / valve-plane return
      return avSideAt(f.pos) <= 0.18;
    });
    let kentAtrialProgress = 0;
    for (const f of kentAtrialFronts) {
      const p = f.reverse ? Math.max(0, (f.progress - 0.22) / 0.78) : Math.min(1, f.progress);
      if (p > kentAtrialProgress) kentAtrialProgress = p;
    }
    // Schedule fallback: EKG may flip to TP while Kent is still mid-atrium — keep the
    // purple atrial shell alive from the limb window even if fronts briefly drop.
    let kentSchedAtrial = false;
    for (const b of branches) {
      if (b.id !== "accessory" && b.id !== "accessoryR") continue;
      if (!b.reverse && !(opts.finding.startsWith("avrtAnti") && b.t0 >= 0.55)) continue;
      const win = effectiveImpulseWindow(b, branches, lesions, b.curveIndex, undefined, curveLayout);
      if (!win) continue;
      const hold = 0.22;
      if (t < win.t0 + 0.08 * (win.t1 - win.t0) || t > win.t1 + hold) continue;
      const span = Math.max(1e-4, win.t1 - win.t0);
      const prog = Math.min(1, Math.max(0, (t - win.t0) / span));
      const atrialProg = b.reverse
        ? Math.max(0, (prog - 0.22) / 0.78)
        : Math.min(1, Math.max(0, (prog - 0.05) / 0.95));
      if (atrialProg > 0) {
        kentSchedAtrial = true;
        if (atrialProg > kentAtrialProgress) kentAtrialProgress = atrialProg;
      }
    }
    const kentAtrialEngage = kentAtrialFronts.length > 0 || kentSchedAtrial;
    // Let atrial field samples stay eligible while Kent is activating atrium
    if (isAvrt && kentAtrialEngage) liveGroups.add("atrial");

    const kentSide = avrtKentSide(opts.finding);
    const kentAtrialOrigin = kentSide
      ? anat
        ? kentInsertAnat[kentSide === "left" ? 0 : 1]!
        : new THREE.Vector3(...KENT_ATRIAL_INSERT[kentSide])
      : null;
    const kentPurpleId: SegmentId =
      kentSide === "right" ? "accessoryR" : "accessory";
    const kentPurpleHex = SEGMENT_FIELD_COLOR[kentPurpleId] ?? 0xc070ff;

    const liveMeta = new Map<
      SegmentId,
      { group: string; t0: number; t1: number; reverse: boolean }
    >();
    // Pick the single most relevant window per segment at t — never min/max across
    // every beat in a multi-QRS cycle (that stretched actTimes and made fields blink).
    const bySeg = new Map<SegmentId, BranchWindow[]>();
    for (const b of branches) {
      const list = bySeg.get(b.id) ?? [];
      list.push(b);
      bySeg.set(b.id, list);
    }
    // Paper-time hold (~120 ms). A raw 0.14 of a 3 s AFib/PAC window swallowed the next QRS.
    const tipHoldMeta = 0.14 * Math.min(1, NSR_PAPER_SEC / cycleSec);
    for (const [id, list] of bySeg) {
      let best: BranchWindow | null = null;
      let bestWin: { t0: number; t1: number } | null = null;
      let bestScore = -Infinity;
      for (const b of list) {
        const win = effectiveImpulseWindow(b, branches, lesions, b.curveIndex, undefined, curveLayout);
        if (!win) continue;
        let score: number;
        if (t >= win.t0 && t <= win.t1) score = 3000 + win.t0;
        else if (t >= win.t0 && t <= win.t1 + tipHoldMeta) score = 2000 + win.t0;
        else if (t < win.t0) score = 1000 - (win.t0 - t);
        else score = 500 - (t - win.t1);
        if (score > bestScore) {
          bestScore = score;
          best = b;
          bestWin = win;
        }
      }
      if (!best || !bestWin) continue;
      const reverse = !!best.reverse || (best.u0 != null && best.u1 != null && best.u1 < best.u0);
      liveMeta.set(id, {
        group: best.group,
        t0: bestWin.t0,
        t1: bestWin.t1,
        reverse,
      });
    }

    // Stable LAT seed span per segment: earliest→latest effective window so the
    // myocardial field always finishes filling even after a later reentry limb starts.
    const seedMeta = new Map<SegmentId, { t0: number; t1: number }>();
    for (const [id, list] of bySeg) {
      const ante = list.filter((b) => !b.reverse);
      const use = ante.length ? ante : list;
      let t0 = Infinity;
      let t1 = -Infinity;
      for (const b of use) {
        const win = effectiveImpulseWindow(b, branches, lesions, b.curveIndex, undefined, curveLayout);
        if (!win) continue;
        t0 = Math.min(t0, win.t0);
        t1 = Math.max(t1, win.t1);
      }
      if (t0 < Infinity) seedMeta.set(id, { t0, t1 });
    }

    // lesions already computed above for liveSegments gating
    // LAT map + myocardial Dijkstra handle delay into blocked territory — no additive lag
    const isRepol = opts.mark === "T" || opts.mark === "ST";
    /** Reentry limbs still traveling — do not snap the field to repol mid-circuit. */
    const reentryLive = fieldFronts.some(
      (f) =>
        f.id === "accessory" ||
        f.id === "accessoryR" ||
        f.id === "avnrtSlow" ||
        f.id === "avnrtFast" ||
        (f.reverse &&
          (f.id === "internodal" || f.id === "sa" || f.id === "av" || f.id === "his")),
    );
    /**
     * Local recovery envelopes once tissue has activated. This is NOT a hard global
     * cut of the depol field — each sample crossfades when its own recovery arrives.
     * Reentry limbs still traveling: don't force mid-circuit grey wipe.
     */
    const allowLocalRepol = !reentryLive;
    const foci = normalizeFoci(opts.ectopyFocus);
    const preEx = opts.preExcitation ?? null;
    const preExPos = preEx ? new THREE.Vector3(...preEx.pos) : null;
    const preExT0 = preEx?.t0 ?? 0;
    const preExT1 = preEx?.t1 ?? 0.38;
    const preExColor = preEx?.color ?? 0xc070ff;
    const preExLive =
      !!preEx &&
      (opts.mark === "PR" || opts.mark === "QRS") &&
      t >= preExT0 &&
      t <= preExT1 + 0.08;

    type LiveFocus = {
      pos: THREE.Vector3;
      color: number;
      t0: number;
      speed: number;
      waveDur: number;
      fireDur: number;
      tissue: "atrial" | "ventricular";
      capture: "myocardium" | "conduction";
      since: number;
      fireSince: number;
      waveActive: boolean;
      firing: boolean;
      /** Clicked stimulate site: its wave keeps the stim color */
      stim: boolean;
      distances: Float32Array;
    };
    const liveFoci: LiveFocus[] = foci.map((f) => {
      const since = fieldAge(t, f.t0 ?? 0.22, longCycle);
      const fireSince = f.fireT0 != null ? fieldAge(t, f.fireT0, longCycle) : since;
      const waveDur = f.waveDur ?? (opts.finding === "pvc" ? 0.38 : 0.55);
      const fireDur = f.fireDur ?? 0.14;
      const pos = anat ? anatomicFocusPos(f) : new THREE.Vector3(...f.pos);
      return {
        pos,
        color: f.color ?? 0xff8844,
        t0: f.t0 ?? 0.22,
        speed: f.speed ?? 0.55,
        waveDur,
        fireDur,
        tissue: f.tissue ?? "ventricular",
        capture: f.capture ?? "myocardium",
        since,
        fireSince,
        waveActive: since >= -0.02 && since <= waveDur,
        firing: fireSince >= 0 && fireSince <= fireDur,
        stim: !!f.label?.startsWith("stim"),
        distances: distancesFromFocus(pos),
      };
    });
    // AFib: one PV ostium emits repeating wavefronts that travel across the atria.
    // Marker pulses each burst; field uses multi-burst travel (see focus loop).
    const AFIB_PV_PERIOD = 0.13;
    if (isAfib && liveFoci.length === 1 && liveFoci[0]!.tissue === "atrial") {
      const f = liveFoci[0]!;
      const phase = ((t % AFIB_PV_PERIOD) + AFIB_PV_PERIOD) % AFIB_PV_PERIOD;
      f.since = phase;
      f.fireSince = phase;
      f.t0 = t - phase;
      f.waveActive = true; // f-waves never idle
      f.firing = phase <= f.fireDur;
      f.speed = 0.4;
      f.waveDur = 0.55;
    }
    /** One fibrillatory cycle (coarse ~300/min, fine ~460/min) as a fraction of the strip. */
    const vfPeriod = (opts.finding === "vfFine" ? 0.13 : 0.2) / cycleSec;
    if (isVf) {
      const period = vfPeriod;
      for (let i = 0; i < liveFoci.length; i++) {
        const f = liveFoci[i]!;
        const phase = ((t - i * period * 0.37) % period + period) % period;
        f.since = phase;
        f.fireSince = phase;
        f.t0 = t - phase;
        f.waveActive = true;
        f.firing = phase < period * 0.28;
        f.waveDur = period * 1.35;
      }
    }
    const stimLive = liveFoci.some((f) => f.stim);
    const hasActiveAtrialFocus = liveFoci.some(
      (f) => f.waveActive && f.tissue === "atrial",
    );

    // Show insulator whenever field is on
    insulator.visible = !anat && fieldGroup.visible;
    const prHisCorridor =
      opts.mark === "PR" &&
      (liveSegments.has("av") || liveSegments.has("his") || opts.active.includes("his"));
    hisGap.visible = !anat && fieldGroup.visible;
    if (hisGap.material instanceof THREE.MeshBasicMaterial) {
      hisGap.material.opacity = prHisCorridor
        ? 0.48 + 0.32 * Math.sin(t * Math.PI * 2 * 2.8)
        : 0.2;
    }

    // One focus marker per pace lead / ectopy site.
    // AVRT: no focus orb — field rides the Kent tube only.
    for (let i = 0; i < FOCUS_POOL; i++) {
      const marker = focusMarkers[i]!;
      const ring = focusRings[i]!;
      const focus = liveFoci[i];
      const show =
        fieldGroup.visible &&
        !isAvrt &&
        ((focus && !preExLive) || (i === 0 && preExLive && !!preExPos));
      marker.visible = !!show;
      ring.visible = !!show;
      if (!show) continue;

      const raw = preExLive && preExPos && i === 0 ? preExPos : focus!.pos;
      const rawArr: [number, number, number] = [raw.x, raw.y, raw.z];
      let fp: THREE.Vector3;
      let n: THREE.Vector3;
      if (anat) {
        fp = raw.clone();
        n = nearestSampleOutward(fp);
      } else {
        const septalFocus =
          inSeptum(rawArr) || ellipsoidNorm2(rawArr) < FIELD_ELLIPSOID.innerLimit * 1.12;
        if (septalFocus) {
          const { n: planeN } = septumCoords(rawArr);
          const face: -1 | 1 = planeN >= 0 ? 1 : -1;
          fp = new THREE.Vector3(...projectOntoSeptum(rawArr, face));
          n = SEPTUM_WALL.normal.clone().multiplyScalar(face);
          fp.addScaledVector(n, 0.02);
        } else {
          fp = new THREE.Vector3(...projectOntoMyocardialShell(rawArr));
          n = ellipsoidNormal(fp);
          fp.addScaledVector(n, 0.028);
        }
      }
      const fc = preExLive && i === 0 ? preExColor : focus!.color;
      marker.position.copy(fp);
      (marker.material as THREE.MeshBasicMaterial).color.setHex(fc);
      ring.position.copy(fp);
      focusRingQuat.setFromUnitVectors(focusRingZ, n);
      ring.quaternion.copy(focusRingQuat);
      (ring.material as THREE.MeshBasicMaterial).color.setHex(fc);

      const fire =
        preExLive && i === 0
          ? Math.max(0, 1 - Math.abs(t - preExT0) / 0.12)
          : focus!.firing
            ? fireEnvelope(focus!.fireSince / Math.max(1e-4, focus!.fireDur))
            : 0;
      const idle = 0.92 + 0.06 * Math.sin(t * Math.PI * 4 + i);
      marker.scale.setScalar(idle + 1.35 * fire);
      ring.scale.setScalar(0.95 + 0.55 * fire);
      (marker.material as THREE.MeshBasicMaterial).opacity = 0.55 + 0.4 * fire;
      (ring.material as THREE.MeshBasicMaterial).opacity = 0.4 + 0.45 * fire;
    }

    // —— Activation map seeds along conduction (ventricular HPS) ——
    // Blocked tracts never seed. Complete BBB: only distal free-wall Purkinje of the
    // intact chamber (septal twigs near midline expand into both sides → look "even").
    const mapSeeds: ActivationSeed[] = [];
    const lafOnly = lesions.has("lbba") && !lesions.has("lbbp") && !lesions.has("lbb");
    const lpfOnly = lesions.has("lbbp") && !lesions.has("lbba") && !lesions.has("lbb");
    const leftComplete =
      lesions.has("lbb") ||
      lesions.has("purkinjeL") ||
      (lesions.has("lbba") && lesions.has("lbbp"));
    const rightComplete = lesions.has("rbb") || lesions.has("purkinjeR");
    const blockedChamber: "left" | "right" | null = leftComplete
      ? "left"
      : rightComplete
        ? "right"
        : null;
    const blockedFascicle: "laf" | "lpf" | null = lafOnly ? "laf" : lpfOnly ? "lpf" : null;
    // With both sides intact, use one causal Purkinje seed window so the broad
    // LV/RV myocardial fields rise together. The shared start is the later
    // junction handoff, so synchronization can never move either side early.
    const leftPurkMeta =
      liveMeta.get("purkinjeL") ?? seedMeta.get("purkinjeL") ?? branchMeta.get("purkinjeL");
    const rightPurkMeta =
      liveMeta.get("purkinjeR") ?? seedMeta.get("purkinjeR") ?? branchMeta.get("purkinjeR");
    const sharedPurkWindow =
      !leftComplete && !rightComplete && leftPurkMeta && rightPurkMeta
        ? {
            t0: Math.max(leftPurkMeta.t0, rightPurkMeta.t0),
            t1: Math.max(leftPurkMeta.t1, rightPurkMeta.t1),
          }
        : null;
    const scheduledWholeSegment = new Set<SegmentId>();
    const scheduledCurve = new Set<string>();
    for (const branch of branches) {
      if (branch.curveIndex == null) scheduledWholeSegment.add(branch.id);
      else scheduledCurve.add(`${branch.id}:${branch.curveIndex}`);
    }

    // Anatomic: every ventricular conduction sample seeds the muscle at the moment
    // the impulse passes it, so the field travels with the wave instead of
    // lighting after the branches have finished.
    // Intact conduction: the muscle fills at its own speed in seconds from where the
    // distal beads actually are — never squeezed onto the strip's QRS window, which
    // ran ahead of the beads whenever the PR or HPS was slower than the trace.
    const branchTimedConducted =
      anat &&
      [...lesions].every((id) => HPS_IDS.has(id) && id !== "his") &&
      !(leftComplete && rightComplete) &&
      !ventricularPaced &&
      !isVf &&
      !preExLive &&
      !liveFoci.some((f) => f.waveActive && f.tissue === "ventricular");
    /** Ectopic / escape ventricular beat: the muscle fills from the focus alone. */
    const focusMapVent =
      anat && (opts.finding === "pvc" || opts.finding === "av3")
        ? liveFoci.find((f) => f.waveActive && f.tissue === "ventricular") ?? null
        : null;
    if (anat) {
      const hpsIds = new Set<SegmentId>(["his", "rbb", "lbb", "lbba", "lbbp", "purkinjeL", "purkinjeR"]);
      for (let pi = 0; pi < probes.length; pi++) {
        const pr = probes[pi]!;
        const id = pr.segmentId;
        if (!hpsIds.has(id)) continue;
        if (
          ventricularPaced ||
          focusMapVent ||
          opts.finding === "av3" ||
          opts.finding === "vfCoarse" ||
          opts.finding === "vfFine" ||
          opts.finding === "vt" ||
          opts.finding === "vtMonoLbbb" ||
          opts.finding === "vtMonoRbbb" ||
          opts.finding === "vtPoly" ||
          opts.finding === "torsades"
        ) {
          continue;
        }
        if (lesions.has(id) || (leftComplete && rightComplete)) continue;
        // The His and proximal bundles are insulated; muscle starts at the septal
        // branch of the LBB and the distal tree.
        // Fascicular block: the blocked wall is reached only through the intact fascicle.
        if (
          branchTimedConducted &&
          (id === "his" ||
            (id === "lbb" && (pr.pathU < 0.5 || lafOnly || lpfOnly)) ||
            ((id === "lbba" || id === "lbbp") && (lafOnly || lpfOnly) && pr.pathU < 0.6) ||
            (id === "rbb" && pr.pathU < 0.6))
        ) {
          continue;
        }
        if (id === "purkinjeL") {
          const fan = curveLayout.lvFan(pr.curveIndex ?? 0);
          if (lafOnly && fan === "laf") continue;
          if (lpfOnly && fan === "lpf") continue;
        }
        const ci = pr.curveIndex ?? 0;
        const sched = branches.find(
          (br) => br.id === id && !br.reverse && (br.curveIndex == null || br.curveIndex === ci),
        );
        if (!sched) continue;
        const win = effectiveImpulseWindow(sched, branches, lesions, ci, undefined, curveLayout);
        if (!win) continue;
        const span = Math.max(1e-4, win.t1 - win.t0);
        mapSeeds.push({
          pos: pr.pos,
          t0: win.t0 + pr.pathU * span,
          segmentId: id,
          capture: "conduction",
          color: pr.color,
        });
      }
    }

    for (let pi = 0; pi < probes.length; pi++) {
      const pr = probes[pi]!;
      const id = pr.segmentId;
      const isPurk = id === "purkinjeL" || id === "purkinjeR";
      if (anat || !isPurk) continue;
      if (
        ventricularPaced ||
        opts.finding === "av3" ||
        opts.finding === "vfCoarse" ||
        opts.finding === "vfFine"
      ) {
        continue;
      }
      if (lesions.has(id)) continue;
      // Myocardial vectors begin at Purkinje exits, not while the impulse ball is
      // still traversing His/bundle tissue. Bundle fronts remain visible on their
      // conduction paths but cannot seed the ventricular shell ahead of a junction.
      // Keep dense left exits and enough right exits for an even RV wave.
      if (id === "purkinjeR" && pi % 2 !== 0) continue;
      const ci = pr.curveIndex ?? 0;
      if (
        !scheduledWholeSegment.has(id) &&
        !scheduledCurve.has(`${id}:${ci}`)
      ) {
        continue;
      }

      if (leftComplete && rightComplete) continue; // trifascicular — ectopy only

      // Field colors = conduction-branch origin. Balls race the HPS first; field seeds
      // fire slightly after the tip so arrows trail in that branch's color.
      if (leftComplete) {
        // LBBB: only distal right Purkinje exits seed myocardial fill.
        if (id !== "purkinjeR" || probeCx[pi]! > -0.28 || pr.pathU < 0.55) {
          continue;
        }
      } else if (rightComplete) {
        // RBBB: only intact left Purkinje exits seed myocardial fill.
        if (id !== "purkinjeL") continue;
        const fan = curveLayout.lvFan(ci);
        if (lafOnly && fan === "laf") continue;
        if (lpfOnly && fan === "lpf") continue;
        // Septal fascicle lives near midline — don't require free-wall x.
        if (fan === "septal") {
          if (pr.pathU < 0.22) continue;
        } else if (probeCx[pi]! < 0.12 || pr.pathU < 0.28) {
          continue;
        }
      } else {
        // NSR / fascicular block: each intact Purkinje tree seeds after handoff.
        if (id === "purkinjeL") {
          const fan = curveLayout.lvFan(ci);
          if (lafOnly && fan === "laf") continue;
          if (lpfOnly && fan === "lpf") continue;
          if (pr.pathU < 0.22) continue;
        } else if (pr.pathU < 0.25 || probeCx[pi]! > 0.02) {
          continue;
        }
      }

      const meta = liveMeta.get(id) ?? seedMeta.get(id) ?? branchMeta.get(id);
      if (!meta) continue;
      const seedWindow = sharedPurkWindow ?? meta;
      const span = Math.max(0.01, seedWindow.t1 - seedWindow.t0);
      // Intact NSR: identical tip lag on L/R so both HPS exits claim myocardium together
      const tipLag = 0.002;
      let t0 = seedWindow.t0 + pr.pathU * span + tipLag;
      // Keep the effective live window: it includes the upstream junction gate.
      // Replacing it with the nominal NSR window let Purkinje LAT start before
      // the RBB/LBB impulse ball had physically reached the takeoff.
      mapSeeds.push({
        pos: pr.pos,
        t0,
        segmentId: id,
        capture: "conduction",
        color: pr.color,
      });
    }
    // Pace / ectopy foci seed the LAT map. Atrial foci stay atrial-only.
    // AFib PV bursts are shell-driven (t0 wobbles) — never seed the vent map with pink.
    // Only seed while the wave is live — stale PVC seeds caused ventricles to light
    // before the next sinus P on multi-beat strips.
    for (const focus of liveFoci) {
      if (!focus.waveActive && !(isAfib && focus.tissue === "atrial")) continue;
      if (focus.tissue === "atrial") {
        if (isAfib) continue;
        mapSeeds.push({
          pos: [focus.pos.x, focus.pos.y, focus.pos.z],
          t0: focus.t0,
          segmentId: "myocardiumA",
          color: focus.color,
        });
        continue;
      }
      mapSeeds.push({
        pos: [focus.pos.x, focus.pos.y, focus.pos.z],
        t0: focus.t0,
        capture: focus.capture,
        color: focus.color,
      });
    }
    if (preEx && preExPos) {
      mapSeeds.push({
        pos: [preExPos.x, preExPos.y, preExPos.z],
        t0: preExT0,
        capture: "myocardium",
        color: preExColor,
      });
    }

    // BBB: slower myocardial fill so the intact → blocked wavefront stays readable
    // Anatomic muscle must not outrun the conduction tree: a fast fill from the
    // first septal seed would light the whole ventricle before the impulse arrived.
    // VT / myocardial focus: never per-chamber sync — that made both walls start
    // together like a fusion/capture beat instead of spreading from the focus.
    const focusDrivenVent =
      opts.finding === "vt" ||
      opts.finding === "vtMonoLbbb" ||
      opts.finding === "vtMonoRbbb" ||
      opts.finding === "vtPoly" ||
      opts.finding === "torsades" ||
      opts.finding === "pvc" ||
      opts.finding === "av3" ||
      ventricularPaced;
    const syncChambers = !leftComplete && !rightComplete && !focusDrivenVent;
    const myoSpeed = branchTimedConducted
      ? 0.05 / cycleSec
      : leftComplete || rightComplete
        ? 0.14
        : lesions.size
          ? 0.09
          : anat
            ? 0.32
            : 0.01;
    const mapKey = `${activationSeedKey(
      mapSeeds,
      opts.lesionIds,
      myoSpeed,
      blockedChamber,
      blockedFascicle,
    )}|${opts.finding}|${cycleSec.toFixed(3)}|sync${syncChambers ? 1 : 0}`;
    let actMap = activationMapCache.get(mapKey);
    if (!actMap) {
      actMap = buildActivationMap({
        samples: sampleInputs,
        seeds: mapSeeds,
        lesionIds: opts.lesionIds,
        myoSpeed,
        blockedChamber,
        blockedFascicle,
        graph: activationGraph,
      });
      // Force ventricular LAT into the EKG QRS window so the large QRS deflection
      // and the myocardial vector field share one timeline (order preserved).
      // Intact NSR: L and R depolarize/recover together on the QRS/T windows.
      // Complete BBB: keep global remap so the blocked chamber stays delayed.
      // Multi-beat / irregular (AFib, flutter, Wenckebach, …): keep absolute
      // branch-timed LATs — remapping onto a fixed NSR QRS kills every other beat.
      if (
        anat &&
        findingUsesFixedQrsAlign(opts.finding) &&
        !ventricularPaced &&
        opts.finding !== "av3" &&
        opts.finding !== "vfCoarse" &&
        opts.finding !== "vfFine" &&
        opts.finding !== "vt" &&
        opts.finding !== "vtMonoLbbb" &&
        opts.finding !== "vtMonoRbbb" &&
        opts.finding !== "vtPoly" &&
        opts.finding !== "torsades" &&
        !branchTimedConducted
      ) {
        radiateFromConduction(actMap, samples, probes, branches, lesions, curveLayout, activationGraph, {
          lafOnly,
          lpfOnly,
        });
      }
      if (findingUsesFixedQrsAlign(opts.finding)) {
        // Both hearts: the wall sweep occupies the same QRS, and recovery the
        // same T, as the deflection on the strip. Arrival order is preserved.
        if (!branchTimedConducted) {
          alignVentricularLatToQrs(actMap, opts.finding, sampleInputs, syncChambers, cycleSec);
        }
        alignVentricularRecoveryToT(actMap, opts.finding, sampleInputs, syncChambers, cycleSec);
        // A slow PR/HPS can put late Purkinje-fed muscle near the T window: keep a plateau.
        const minPlateau = 0.1 * Math.min(1, NSR_PAPER_SEC / cycleSec);
        for (let i = 0; i < actMap.samples.length; i++) {
          const st = actMap.samples[i]!;
          if (sampleInputs[i]?.tissue !== "ventricular" || st.lat >= 1e8) continue;
          if (st.recovery < st.lat + minPlateau) {
            st.recovery = st.lat + minPlateau;
            st.apd = minPlateau;
          }
        }
      } else {
        if (focusMapVent) {
          const span = (opts.finding === "pvc" ? 0.16 : 0.14) / cycleSec;
          alignFocusLatToWideQrs(actMap, sampleInputs, focusMapVent.t0, span);
        }
        // Multi-beat strips: APD is authored in NSR cycle-fraction (~0.26 of 0.86 s).
        // Keep ~224 ms of plateau so T matches the strip instead of 0.26 of a 3 s loop.
        const paper = NSR_PAPER_SEC / cycleSec;
        for (let i = 0; i < actMap.samples.length; i++) {
          if (sampleInputs[i]?.tissue !== "ventricular") continue;
          const st = actMap.samples[i]!;
          if (st.lat >= 1e8) continue;
          st.apd = Math.max(0.035, st.apd * paper);
          st.recovery = st.lat + st.apd;
        }
      }
      activationMapCache.set(mapKey, actMap);
      if (activationMapCache.size > ACTIVATION_MAP_CACHE_LIMIT) {
        const oldest = activationMapCache.keys().next().value as string | undefined;
        if (oldest) activationMapCache.delete(oldest);
      }
    } else {
      // Refresh LRU order.
      activationMapCache.delete(mapKey);
      activationMapCache.set(mapKey, actMap);
    }
    lastQrsFrac = actMap.qrsFrac;
    {
      // Captured = depolarized and not yet recovered; ease toward it so tubes fade smoothly.
      const sum = { left: 0, right: 0, laf: 0, lpf: 0 };
      const cnt = { left: 0, right: 0, laf: 0, lpf: 0 };
      if (blockedChamber || blockedFascicle) {
        for (let i = 0; i < samples.length; i++) {
          const s = samples[i]!;
          if (s.tissue !== "ventricular") continue;
          const st = actMap.samples[i]!;
          const on = st.lat < 1e8 && t >= st.lat && t < st.recovery ? 1 : 0;
          const c = s.canon;
          const terr: (keyof typeof sum)[] = [];
          if (blockedChamber === "left" && c.x > 0.04) terr.push("left");
          if (blockedChamber === "right" && c.x < -0.04) terr.push("right");
          if (blockedFascicle === "laf" && !s.septal && c.x > 0.12 && c.z > -0.05 && c.y > -1.08) terr.push("laf");
          if (blockedFascicle === "lpf" && !s.septal && c.x > 0.1 && c.z < -0.12 && c.y < -0.35) terr.push("lpf");
          for (const k of terr) {
            sum[k] += on;
            cnt[k]++;
          }
        }
      }
      for (const k of ["left", "right", "laf", "lpf"] as const) {
        const target = cnt[k] ? Math.min(1, (sum[k] / cnt[k]) * 1.25) : 0;
        passiveEngage[k] += (target - passiveEngage[k]) * 0.25;
      }
    }
    const beatOnsets = findingUsesFixedQrsAlign(opts.finding)
      ? []
      : qrsBeatOnsets(branches);
    const beatLeadIn = 0.02 * Math.min(1, NSR_PAPER_SEC / cycleSec);
    /** One atrial APD (~105 ms of paper) for every atrial sample. */
    const atrialApd = 0.12 * Math.min(1, NSR_PAPER_SEC / cycleSec);
    /** Ventricular plateau / recovery envelopes are NSR-paper cycle fractions. */
    const ventPaperK = Math.min(1, NSR_PAPER_SEC / cycleSec);

    // Resultant direction comes only from the strip leads (below). Field physics
    // still runs when Field is on; it no longer steers the gold arrow.

    let atrialMechSum = 0;
    let atrialMechN = 0;
    let ventMechSum = 0;
    let ventMechN = 0;

    // Field arrows/balls are the expensive path — skip entirely when field is off.
    if (!fieldGroup.visible) {
      for (const b of blanketMeshes) b.mesh.visible = false;
      for (let si = 0; si < samples.length; si++) {
        const s = samples[si]!;
        if (s.arrow.visible) s.arrow.visible = false;
        if (s.ball.visible) s.ball.visible = false;
        s.glow = 0;
      }
      applyMechDrive(opts, { atrial: 0, ventricular: 0 });
    } else for (let si = 0; si < samples.length; si++) {
      const s = samples[si]!;
      const mapSt = actMap.samples[si]!;
      if (s.tissue === "insulator") {
        // Fibrous plane = insulator: grey dots only (no current → no arrows)
        s.arrow.visible = false;
        s.ball.visible = true;
        s.ball.position.copy(s.pos);
        s.ball.scale.setScalar(0.55);
        const bm = s.ball.material;
        if (bm instanceof THREE.MeshBasicMaterial) {
          bm.color.setHex(0x9aa4ae);
          bm.opacity = 0.4;
        }
        s.glow = 0;
        continue;
      }
      const hisWaveLocal =
        !!liveHisFront &&
        s.pos.distanceToSquared(liveHisFront.pos) <
          (opts.mark === "PR" ? 0.42 * 0.42 : 0.34 * 0.34);

      // Blocked free-wall territory stays dark until myocardial LAT arrives —
      // including on ST/T. Never show grey recovery on tissue that has not
      // depolarized yet. Isolated LAFB/LPFB: true septum is NOT blocked — the
      // septal Purkinje fiber remains intact whenever the main LBB is up.
      // Allow a short crest lead-in so the traveling front is visible as it arrives.
      const septalSample = s.septal === true;
      const awaitingBlockFill =
        s.tissue === "ventricular" &&
        ((blockedChamber === "left" && s.canon.x > 0.04) ||
          (blockedChamber === "right" && s.canon.x < -0.04) ||
          (blockedFascicle === "laf" &&
            !septalSample &&
            s.canon.x > 0.12 &&
            s.canon.z > -0.05 &&
            s.canon.y > -1.08) ||
          (blockedFascicle === "lpf" &&
            !septalSample &&
            s.canon.x > 0.1 &&
            s.canon.z < -0.12 &&
            s.canon.y < -0.35));
      if (awaitingBlockFill && mapSt.lat >= 1e8) {
        s.arrow.visible = false;
        s.ball.visible = false;
        s.glow = 0;
        continue;
      }
      if (awaitingBlockFill && t + 0.035 < mapSt.lat) {
        s.arrow.visible = false;
        s.ball.visible = false;
        s.glow = 0;
        continue;
      }

      // Prefer pathway timing for atria; LAT map is ventricular HPS.
      // Blocked tracts never contribute pathway actTime — myocardium fills from intact seeds.
      // Fascicular block: free-wall Purkinje of the blocked fascicle is mute; septum /
      // septal Purkinje keep pathway timing when LBB itself is intact.
      const blockTerritory =
        lesions.has(s.nearestId) ||
        (leftComplete && !rightComplete && s.canon.x > 0.02) ||
        (rightComplete && !leftComplete && s.canon.x < -0.02) ||
        (lafOnly &&
          (s.nearestId === "lbba" ||
            (s.nearestId === "purkinjeL" &&
              !septalSample &&
              s.canon.z > -0.08 &&
              s.canon.x < 0.62))) ||
        (lpfOnly &&
          (s.nearestId === "lbbp" ||
            (s.nearestId === "purkinjeL" && !septalSample && s.canon.z < -0.15)));

      let act =
        s.tissue === "atrial" || mapSt.lat >= 1e8 ? s.actTime : mapSt.lat;
      const lmLive = blockTerritory ? undefined : liveMeta.get(s.nearestId);
      if (lmLive) {
        const uFrac = lmLive.reverse ? 1 - s.pathU : s.pathU;
        const pathAct = lmLive.t0 + uFrac * (lmLive.t1 - lmLive.t0);
        if (s.tissue === "atrial") {
          act = pathAct;
        } else if (
          (s.nearestId === "accessory" || s.nearestId === "accessoryR") &&
          mapSt.lat < 1e8
        ) {
          // Kent hugs LV endocardium — many free-wall samples are "nearest" to
          // accessory. Keep myocardial LAT for ventricular fill; don't let
          // retrograde Kent path timing age those samples off early.
          act = mapSt.lat;
        } else if (s.pathDist < 0.11) {
          // On the fiber corridor only: droplet can track the ball tip
          act = Math.min(mapSt.lat < 1e8 ? mapSt.lat : pathAct, pathAct);
        } else if (mapSt.lat < 1e8) {
          // Free-wall myocardium: NEVER light from pathway time ahead of LAT
          act = mapSt.lat;
        }
      }

      // Field-first myocardial capture: expanding shell from each pace / ectopy tip.
      let fromMyoFocus = false;
      let engagedTract = false;
      let focusColor: number | null = null;
      let focusIsStim = false;
      let focusDir: THREE.Vector3 | null = null;
      let focusTissue: "atrial" | "ventricular" | null = null;
      let shellReached = false;
      let anyEctopyWave = false;
      let focusLocalAge = 0;
      for (const focus of liveFoci) {
        // AFib f-waves continue through ST/T; other ectopy pauses on ventricular repol
        if (!focus.waveActive) continue;
        const onFocusMap = focus === focusMapVent && s.tissue === "ventricular" && mapSt.lat < 1e8;
        if (isRepol && !(isAfib && focus.tissue === "atrial") && !onFocusMap) continue;
        const tissueOk = s.tissue === focus.tissue;
        if (!tissueOk) continue;
        // AV plane: atrial sources stay atrial unless AV-node corridor or accessory
        if (
          focus.tissue === "atrial" &&
          !atrialSourceMayDriveSample(s, accessoryLive, avNodeLive, avPlane)
        ) {
          continue;
        }
        anyEctopyWave = true;
        const dFocus = focus.distances[si]!;

        if (isAfib && focus.tissue === "atrial") {
          // Repeating PV emissions: sample lights when a wavefront arrives and briefly after.
          // period < wave travel so successive pink fronts sweep the atrial shell.
          const period = 0.13;
          const speed = Math.max(0.28, focus.speed);
          const hold = 0.1;
          let bestAge = Infinity;
          const burst0 = Math.floor(t / period);
          for (let b = 0; b < 5; b++) {
            const emit = (burst0 - b) * period;
            const arrive = emit + dFocus * speed;
            let age = t - arrive;
            if (age < -0.5) age += 1;
            if (age > 0.5) age -= 1;
            if (age >= -0.03 && age <= hold && age < bestAge) bestAge = age;
          }
          if (bestAge < Infinity) {
            shellReached = true;
            fromMyoFocus = true;
            focusTissue = "atrial";
            focusColor = focus.color;
            focusIsStim = focus.stim;
            focusLocalAge = bestAge;
            tmpOutward.copy(s.pos).sub(focus.pos);
            if (tmpOutward.lengthSq() > 1e-8) {
              focusDir = projectSampleOntoWall(tmpOutward, s);
              if (!(accessoryLive && s.kentCross)) {
                clampAv(s.pos, focusDir, true);
              }
            }
          }
          continue;
        }

        // Escape / PVC beats follow their QRS-squeezed map, not the slow shell.
        const mapClock = onFocusMap;
        const fieldAct = mapClock ? mapSt.lat : focus.t0 + dFocus * focus.speed;
        const radiusNow = Math.max(0, focus.since / Math.max(1e-4, focus.speed));
        // Soft shell edge so the wave expands smoothly then dissipates
        const softEdge = 0.12;
        const reached = mapClock ? fieldAct <= t + 0.01 : dFocus <= radiusNow + softEdge;
        if (reached) shellReached = true;
        const tractReady =
          reached &&
          !!lmLive &&
          t >= lmLive.t0 &&
          (focus.tissue === "ventricular"
            ? lmLive.group === "ectopy" ||
              s.nearestId === "purkinjeL" ||
              s.nearestId === "purkinjeR" ||
              s.nearestId === "rbb" ||
              s.nearestId === "lbb" ||
              s.nearestId === "lbba" ||
              s.nearestId === "lbbp"
            : lmLive.group === "ectopy" ||
              lmLive.group === "atrial" ||
              s.nearestId === "internodal" ||
              s.nearestId === "av" ||
              s.nearestId === "sa");

        if (reached || fieldAct <= t + 0.04) {
          if (!fromMyoFocus || fieldAct < act) {
            act = fieldAct;
            fromMyoFocus = true;
            focusTissue = focus.tissue;
            focusColor = focus.color;
            focusIsStim = focus.stim;
            focusLocalAge = mapClock ? t - fieldAct : focus.since - dFocus * focus.speed;
            // VT leaves the ectopic focus and spreads through muscle. Other beats
            // keep the activation-map direction when one exists.
            const vtFocus =
              opts.finding === "vt" ||
              opts.finding === "vtMonoLbbb" ||
              opts.finding === "vtMonoRbbb" ||
              opts.finding === "vtPoly" ||
              opts.finding === "torsades";
            if (!vtFocus && mapSt.depolDir.lengthSq() > 1e-10 && mapSt.lat < 1e8) {
              focusDir = tmpFocusDir.copy(mapSt.depolDir);
              projectSampleOntoWall(focusDir, s);
            } else {
              tmpOutward.copy(s.pos).sub(focus.pos);
              if (tmpOutward.lengthSq() > 1e-8) {
                focusDir = projectSampleOntoWall(tmpOutward, s);
              }
            }
          }
        }
        if (tractReady) engagedTract = true;
      }
      // Antidromic pre-excitation: purple field traveling from Kent ventricular tip
      if (preExLive && preExPos && (s.tissue === "ventricular" || s.nearestId === "accessory" || s.nearestId === "accessoryR") && !isRepol) {
        const dFocus =
          layout === "anatomic"
            ? preExPos.distanceTo(s.pos)
            : myocardialTravelDistance(preExPos, s.pos);
        const fieldAct = preExT0 + dFocus * 0.58;
        // Thin traveling shell — not a long diffuse fill of random arrows
        if (
          fieldAct <= preExT1 + 0.16 &&
          Math.abs(t - fieldAct) < 0.12 &&
          (!lmLive || fieldAct <= act + 0.06 || s.nearestId === "accessory" || s.nearestId === "accessoryR")
        ) {
          act = Math.min(act, fieldAct);
          fromMyoFocus = true;
          focusTissue = "ventricular";
          focusColor = preExColor;
          focusLocalAge = t - fieldAct;
          shellReached = true;
          if (mapSt.depolDir.lengthSq() > 1e-10 && mapSt.lat < 1e8) {
            focusDir = tmpFocusDir.copy(mapSt.depolDir);
            projectSampleOntoWall(focusDir, s);
          } else {
            tmpOutward.copy(s.pos).sub(preExPos);
            if (tmpOutward.lengthSq() > 1e-8) {
              focusDir = projectSampleOntoWall(tmpOutward, s);
            }
          }
        }
      }

      // Blocked territory activates via myocardial LAT (intact-side seeds) — do not
      // darken nearest-lesion samples or add artificial chamber delays.

      // Repolarization wave follows depol with delay (~ST/T)
      const meta = blockTerritory
        ? undefined
        : liveMeta.get(s.nearestId) ?? branchMeta.get(s.nearestId);
      const groupOk =
        fromMyoFocus ||
        blockTerritory ||
        liveGroups.size === 0 ||
        !meta ||
        liveGroups.has(meta.group) ||
        liveSegments.has(s.nearestId);

      // Chamber gating from EKG mark
      let chamberOk = true;
      if (
        opts.mark === "P" ||
        (opts.mark === "PR" &&
          opts.finding !== "avrtAntiLeft" &&
          opts.finding !== "avrtAntiRight")
      ) {
        // Atrial shell + AV/His only on/below the fibrous plane (no red arrows above it)
        chamberOk =
          s.tissue === "atrial" ||
          hisWaveLocal ||
          (((s.nearestId === "av" || s.nearestId === "his") || hisWaveLocal) &&
            s.avSide >= -0.01);
      } else if (opts.mark === "QRS" || opts.mark === "ST" || opts.mark === "T") {
        chamberOk =
          s.tissue === "ventricular" ||
          s.nearestId === "accessory" ||
          s.nearestId === "accessoryR" ||
          opts.finding === "av3" ||
          opts.finding === "av3Junctional" ||
          // His field along the penetration / septal His
          s.nearestId === "his";
        if ((isAfib || isFlutter) && s.tissue === "atrial") chamberOk = true;
        // Dual-chamber / atrial pace: finish atrial capture field into early QRS
        if (
          isPaced &&
          s.tissue === "atrial" &&
          fromMyoFocus &&
          focusTissue === "atrial"
        ) {
          chamberOk = true;
        }
        // AVRT: show field crossing the fibrous plane along the Kent insertion
        if (accessoryLive && s.kentCross) chamberOk = true;
        // Kent atrial phase: open the atrial shell so the field can propagate
        if (
          isAvrt &&
          s.tissue === "atrial" &&
          (kentAtrialEngage ||
            (accessoryLive &&
              (liveMeta.get("accessory")?.reverse || liveMeta.get("accessoryR")?.reverse)))
        ) {
          chamberOk = true;
        }
        // AVNRT: retrograde atrial echo rides on QRS/ST/T — keep atrium open while the loop is live
        if (
          isAvnrt &&
          s.tissue === "atrial" &&
          (liveSegments.has("avnrtSlow") ||
            liveSegments.has("avnrtFast") ||
            liveSegments.has("internodal") ||
            liveSegments.has("sa") ||
            reentryLive)
        ) {
          chamberOk = true;
        }
        // Dual-pathway / Kent corridor samples near the node
        if (
          isAvnrt &&
          (s.nearestId === "avnrtSlow" ||
            s.nearestId === "avnrtFast" ||
            s.nearestId === "av" ||
            avNearHis(avPlane, s.pos))
        ) {
          chamberOk = true;
        }
      } else if (opts.mark === "TP") {
        chamberOk = (isAfib || isFlutter) && s.tissue === "atrial";
        // AVRT: retrograde atrial echo often lands on a TP-labeled phase — keep atrium
        // + Kent corridor lit while the purple wave is still spreading.
        if (
          isAvrt &&
          (kentAtrialEngage ||
            accessoryLive ||
            liveMeta.get("accessory")?.reverse ||
            liveMeta.get("accessoryR")?.reverse) &&
          (s.tissue === "atrial" ||
            s.nearestId === "accessory" ||
            s.nearestId === "accessoryR" ||
            s.kentCross)
        ) {
          chamberOk = true;
        }
        if (
          isAvnrt &&
          s.tissue === "atrial" &&
          (liveSegments.has("avnrtSlow") ||
            liveSegments.has("avnrtFast") ||
            liveSegments.has("internodal") ||
            reentryLive)
        ) {
          chamberOk = true;
        }
      }
      if (
        (opts.finding === "avrtAntiLeft" ||
          opts.finding === "avrtAntiRight" ||
          opts.finding === "avrtOrthoLeft" ||
          opts.finding === "avrtOrthoRight") &&
        (opts.mark === "P" || opts.mark === "PR") &&
        (s.tissue === "atrial" ||
          s.nearestId === "accessory" ||
          s.nearestId === "accessoryR" ||
          s.kentCross ||
          (opts.finding.startsWith("avrtAnti") && s.tissue === "ventricular"))
      ) {
        chamberOk = true;
      }
      if (
        opts.finding === "vt" ||
        opts.finding === "vtMonoLbbb" ||
        opts.finding === "vtMonoRbbb" ||
        opts.finding === "vtPoly" ||
        opts.finding === "torsades" ||
        opts.finding === "vfCoarse" ||
        opts.finding === "vfFine" ||
        opts.finding === "av3"
      ) {
        chamberOk = s.tissue === "ventricular" || s.nearestId === "accessory" || s.nearestId === "accessoryR";
      } else if (
        !isAvrt &&
        fromMyoFocus &&
        focusTissue === "atrial" &&
        s.tissue !== "ventricular"
      ) {
        // PAC / AFib / atrial pace — AV-plane rule. Never let an atrial focus
        // darken the ventricles while the EKG is in QRS/ST/T.
        chamberOk = atrialSourceMayDriveSample(s, accessoryLive, avNodeLive, avPlane);
      } else if (!isAvrt && fromMyoFocus) {
        chamberOk = s.tissue === "ventricular" || s.nearestId === "accessory" || s.nearestId === "accessoryR";
      }

      // —— Local field = superposition of concurrent conduction activities ——
      // Magnitude / direction = vector sum; color = discrete dominant source.
      // As each activity fades, magnitude decays smoothly (no hard cut-off).
      const blockSideSample =
        (blockedChamber === "left" && s.canon.x > 0.04) ||
        (blockedChamber === "right" && s.canon.x < -0.04) ||
        (blockedFascicle === "laf" && !septalSample && s.canon.x > 0.12 && s.canon.z > -0.05) ||
        (blockedFascicle === "lpf" && !septalSample && s.canon.x > 0.1 && s.canon.z < -0.12);

      // Ventricular: use map LAT + remapped recovery so L/R grey crest together on T.
      // Free-wall myocardium with no map LAT must stay unactivated (no pathway fallback
      // that would invent a recovery clock on blocked tissue).
      let lat =
        fromMyoFocus
          ? act
          : s.tissue === "atrial" || opts.mark === "P" || (opts.mark === "PR" && s.tissue !== "ventricular")
            ? act
            : mapSt && mapSt.lat < 1e8
              ? s.tissue === "ventricular"
                ? mapSt.lat
                : s.pathDist < 0.11
                  ? Math.min(mapSt.lat, act)
                  : mapSt.lat
              : s.tissue === "ventricular"
                ? 1e9
                : act;
      const apdLocal =
        mapSt && mapSt.apd > 0
          ? // Keep atrial APD short, but not so short the field snaps off mid-PR.
            s.tissue === "atrial"
              ? Math.min(Math.max(mapSt.apd, 0.1), 0.14)
              : mapSt.apd
          : s.tissue === "atrial"
            ? 0.12
            : 0.27;
      let recovery =
        s.tissue === "ventricular"
          ? mapSt && mapSt.recovery < 1e8 && lat < 1e8
            ? mapSt.recovery
            : 1e9
          : lat < 1e8
            ? lat + apdLocal
            : act + apdLocal;
      if (s.tissue === "ventricular" && beatOnsets.length > 1 && !fromMyoFocus && !focusMapVent) {
        const shifted = reanchorToBeat(lat, recovery, t, beatOnsets, beatLeadIn);
        lat = shifted.lat;
        recovery = shifted.recovery;
      }
      // Atria recover in the order they depolarized: lock each sample's activation
      // time when it fires and recover one uniform APD later. The live act source
      // switches between tracts mid-beat, which scattered the grey.
      if (s.tissue === "atrial" && !isAfib && !isFlutter) {
        // Tissue nearest a tract this rhythm never uses (e.g. the flutter loop in
        // sinus) has no pathway clock — it activates from already-fired neighbours.
        // Paced atrium: only the lead's capture wave starts the clock; the rest
        // activates outward from captured neighbours.
        const ownClock =
          isPaced && hasActiveAtrialFocus
            ? fromMyoFocus
            : fromMyoFocus || !!lmLive || bySeg.has(s.nearestId);
        let candidate = ownClock && lat < 1e8 ? lat : Number.POSITIVE_INFINITY;
        let candidateColor = s.nearestColor;
        if (!ownClock) {
          const nb = activationGraph.neighbors[si]!;
          const nd = activationGraph.dists[si]!;
          for (let k = 0; k < nb.length; k++) {
            const o = samples[nb[k]!]!;
            if (o.tissue !== "atrial" || !Number.isFinite(o.atrialLatch)) continue;
            const c = o.atrialLatch + (nd[k]! * ATRIAL_MYO_SEC_PER_UNIT) / cycleSec;
            if (c < candidate) {
              candidate = c;
              candidateColor = o.atrialColor;
            }
          }
        }
        const latched = s.atrialLatch;
        if (Number.isFinite(latched) && t < latched - 0.002) s.atrialLatch = Number.NaN;
        const held = s.atrialLatch;
        const newBeat =
          !Number.isFinite(held) || (candidate > held + atrialApd + 0.03 && t >= candidate);
        if (newBeat && t >= candidate) {
          s.atrialLatch = candidate;
          s.atrialColor = candidateColor;
        }
        if (Number.isFinite(s.atrialLatch)) {
          lat = s.atrialLatch;
          recovery = lat + atrialApd;
        } else if (!ownClock) {
          lat = 1e9;
          recovery = 1e9;
        } else if (lat < 1e8) {
          recovery = lat + atrialApd;
        }
      }
      let depolAge = fieldAge(t, lat < 1e8 ? lat : act, longCycle);
      const delayedAge = depolAge - arrowDelayFrac;
      const tissueColor =
        s.tissue === "atrial" && !isAfib && !isFlutter ? s.atrialColor : s.nearestColor;

      tmpFieldAcc.set(0, 0, 0);
      let totalW = 0;
      let bestW = 0;
      let bestColor =
        s.tissue === "ventricular" && mapSt.lat < 1e8 && mapSt.originColor
          ? mapSt.originColor
          : tissueColor;
      let frontIntensity = 0;
      let pathDrive = 0;
      let pvcDrive = 0;

      // Local recovery — only after this sample has actually depolarized.
      // Never grey-out tissue that is still waiting on LAT (esp. BBB blocked fill).
      const repolAgeLocal = fieldAge(t, recovery, longCycle);
      const hasDepolarized =
        lat < 1e8 &&
        recovery < 1e8 &&
        Number.isFinite(depolAge) &&
        t >= lat - 0.005 &&
        delayedAge > 0 &&
        recovery > lat + 0.04;
      const localRepol =
        allowLocalRepol &&
        hasDepolarized &&
        repolAgeLocal > (s.tissue === "atrial" ? -0.035 : -0.04)
          ? s.tissue === "atrial"
            ? atrialRecoveryEnvelope(repolAgeLocal)
            : recoveryEnvelope(repolAgeLocal / ventPaperK)
          : 0;
      // Soft crossfade — depol / plateau linger while recovery rises (no hard cut)
      const depolMute = localRepol > 0.02 ? Math.max(0, 1 - localRepol * 0.85) : 1;
      const apdSpanLocal = Math.max(0.04, recovery - lat);
      const inRefractory =
        hasDepolarized &&
        t < recovery &&
        localRepol < 0.1 &&
        delayedAge > 0.04;

      const addContrib = (w: number, d: THREE.Vector3, color: number) => {
        if (w < 0.012 || d.lengthSq() < 1e-10) return;
        tmpFieldAcc.addScaledVector(d, w);
        totalW += w;
        if (w > bestW) {
          bestW = w;
          bestColor = color;
        }
      };

      // 1) Live pathway fronts — sum all nearby wakes (His + both bundles, etc.)
      // BBB blocked free-wall: allow fronts near the septum so the cross is visible;
      // deep free-wall still waits on myocardial LAT (blockSideSample deep).
      const allowBlockSideFronts =
        blockSideSample &&
        ((blockedChamber === "left" && s.canon.x < 0.32) ||
          (blockedChamber === "right" && s.canon.x > -0.32) ||
          blockedFascicle != null);
      if (chamberOk && fieldFronts.length && (!blockSideSample || allowBlockSideFronts)) {
        const wantAtrial = s.tissue === "atrial";
        // AFib: PV pink wavefront owns the atrial field — don't let internodal yellow drown it
        const muteAtrialPath = isAfib && wantAtrial && fromMyoFocus;
        // AVRT: mute sinus / Bachmann — Kent fronts own the retrograde atrium
        const muteBachmann = isAvrt && accessoryLive && (wantAtrial || s.kentCross);
        for (const f of fieldFronts) {
          const frontIsAtrial = f.atrial || isAtrialFrontId(f.id);
          const isAccessoryFront = f.id === "accessory" || f.id === "accessoryR";
          const accReverse = isAccessoryFront && f.reverse;
          if (muteAtrialPath && frontIsAtrial) continue;
          if (muteBachmann && (f.id === "sa" || f.id === "internodal") && !isAccessoryFront) continue;
          // Atrial fronts never paint ventricle except AV-node corridor / accessory
          if (frontIsAtrial) {
            if (
              !atrialSourceMayDriveSample(s, accessoryLive, avNodeLive, avPlane)
            ) {
              continue;
            }
          } else if (wantAtrial && f.id !== "av" && f.id !== "his" && !isAccessoryFront) {
            // Ventricular fronts stay out of the atria (His/AV/Kent may meet at the plane)
            continue;
          }
          if (
            wantAtrial !== frontIsAtrial &&
            f.id !== "his" &&
            f.id !== "av" &&
            !isAccessoryFront &&
            !(accessoryLive && s.kentCross)
          ) {
            continue;
          }
          tmpToFront.copy(s.pos).sub(f.pos);
          const along = tmpToFront.dot(f.dir);
          const lat2 = tmpToFront.lengthSq() - along * along;
          const latD = lat2 > 0 ? Math.sqrt(lat2) : 0;
          const flutterFront = f.id === "flutter";
          const accIntoAtrium = isAccessoryFront && wantAtrial && (accReverse || kentAtrialEngage);
          const onKentCorridor =
            isAccessoryFront &&
            (s.kentCross ||
              s.nearestId === "accessory" ||
              s.nearestId === "accessoryR");
          // AVRT: wide purple wake along the whole Kent tube (not a thin tip speck)
          const accLatMax = accIntoAtrium
            ? 0.9
            : isAvrt
              ? onKentCorridor
                ? 0.58
                : 0.36
              : accReverse
                ? 0.24
                : 0.18;
          if (
            isAccessoryFront &&
            !wantAtrial &&
            !onKentCorridor &&
            latD > accLatMax
          ) {
            continue;
          }
          if (
            isAccessoryFront &&
            wantAtrial &&
            !accIntoAtrium &&
            latD > (isAvrt ? 0.45 : 0.28)
          ) {
            continue;
          }
          const leftHps = isLeftHpsId(f.id);
          const rightHps = isRightHpsId(f.id);
          // Paced myocardial color remains owned by the lead. Reverse HPS
          // recruitment may still show on the conduction anatomy, but must not
          // repaint the ventricular field blue/green after the paced QRS.
          if (ventricularPaced && !wantAtrial && (leftHps || rightHps)) continue;
          // Tiny lead so the crest sits on the circle, not ahead of it.
          const lead = accIntoAtrium
            ? 0.16
            : wantAtrial
              ? flutterFront
                ? 0.08
                : 0.055
              : isAccessoryFront
                ? isAvrt
                  ? 0.12
                  : accReverse
                    ? 0.08
                    : 0.07
                : leftHps || rightHps
                  ? 0.06
                  : 0.045;
          // Pathway droplet: corridor around the tip. Both HPS sides similar caliber;
          // chamber-locked so green/blue don't paint the opposite free wall early.
          if ((leftHps || rightHps) && !wantAtrial) {
            // Hard chamber lock — blue never paints LV free wall; green never paints RV
            if (leftHps && s.canon.x < -0.05) continue;
            if (rightHps && s.canon.x > -0.02) continue;
            // Never paint ahead of the tip along the tract
            if (along > 0.1) continue;
            // The moving conduction ball emits a local wave into nearby ventricular
            // tissue. The along/latD limits keep this attached to the ball rather
            // than allowing the myocardial shell to activate distally ahead of it.
            if (lat >= 1e8) continue;
          }
          const wake = accIntoAtrium
            ? 0.75 + 0.35 * kentAtrialProgress
            : wantAtrial
              ? flutterFront
                ? 0.42
                : 0.28
              : isAccessoryFront
                ? isAvrt
                  ? 0.72
                  : accReverse
                    ? 0.4
                    : 0.28
                : leftHps || rightHps
                  ? 0.2
                  : 0.22;
          const sigma = accIntoAtrium
            ? 0.3 + 0.32 * kentAtrialProgress
            : wantAtrial
              ? flutterFront
                ? 0.18
                : 0.12
              : isAccessoryFront
                ? isAvrt
                  ? onKentCorridor
                    ? 0.28
                    : 0.2
                  : accReverse
                    ? 0.16
                    : 0.12
                : leftHps || rightHps
                  ? 0.14
                  : 0.12;
          if (along > lead || along < -wake || latD > sigma * 2.8) continue;
          const alongW =
            along >= 0
              ? Math.exp(-(along * along) / (2 * lead * lead * 0.55))
              : Math.exp(along / (wake * 0.55));
          const latW = Math.exp(-(latD * latD) / (2 * sigma * sigma));
          // Radial bloom from the bead — the circle initiates the field.
          const dist = Math.sqrt(along * along + latD * latD);
          const emitR = Math.max(0.07, sigma * 1.15);
          const radial = Math.exp(-(dist * dist) / (2 * emitR * emitR));
          const prog = 0.55 + 0.45 * Math.min(1, Math.max(0, f.progress));
          const sourceScale =
            leftHps || rightHps
              ? 1.35
              : frontMass(f.id) * hpsFieldBalance(f.id);
          const w =
            Math.max(alongW * latW, radial * 1.15) *
            prog *
            sourceScale *
            (flutterFront
              ? 1.35
              : accIntoAtrium
                ? 1.65 + 0.35 * kentAtrialProgress
                : isAccessoryFront && isAvrt
                  ? 1.85
                  : accReverse
                    ? 1.45
                    : isAccessoryFront
                      ? 1.3
                      : 1.15);
          // Near the fibre the ball owns the crest; free wall still gets a local bloom
          // so the field reads as emitted by the circle, not a separate LAT sheet.
          const frontW =
            s.tissue === "ventricular" && !isAccessoryFront && s.pathDist > 0.09
              ? w * (leftHps || rightHps ? 0.85 : 0.45) * (0.55 + 0.45 * radial)
              : w;
          frontIntensity = Math.max(frontIntensity, frontW);
          // AVRT: accessory fronts always paint Kent purple
          const frontColor = isAccessoryFront
            ? SEGMENT_FIELD_COLOR[f.id] ?? 0xc070ff
            : chamberLockedFieldColor(s.canon, f.color, f.id, blockedChamber);
          // Prefer the traveling Kent tangent — don't lerp toward stale nearest-path noise
          tmpContribDir.copy(f.dir).lerp(s.dir, isAccessoryFront ? 0.04 : 0.18);
          projectSampleOntoWall(tmpContribDir, s);
          if (s.tissue === "ventricular" && !isAccessoryFront) {
            biasVentricularApexward(tmpContribDir, s, avPlane);
            projectSampleOntoWall(tmpContribDir, s);
          }
          // Atrial front dirs cannot aim across the plane outside His gap / accessory
          if (frontIsAtrial && !(accessoryLive && s.kentCross)) {
            clampAv(s.pos, tmpContribDir, true);
          }
          if (accIntoAtrium) clampAv(s.pos, tmpContribDir, true);
          addContrib(frontW * depolMute, tmpContribDir, frontColor);
        }
      }

      // His is short and lies inside the fibrous penetration corridor, where the
      // generic shell wake has few samples. Give the moving His ball a compact,
      // explicit red emitter so the pre-bifurcation ventricular vector is visible.
      if (chamberOk && liveHisFront && hisWaveLocal && depolMute > 0.04) {
        const d = s.pos.distanceTo(liveHisFront.pos);
        const reach = opts.mark === "PR" ? 0.32 : 0.26;
        const edge = Math.max(0, 1 - d / reach);
        // Peak hard on the His ball so the red field reads as emitted by it.
        const radial = Math.exp(-(d * d) / (2 * 0.1 * 0.1));
        const gain = opts.mark === "PR" ? 2.0 : 1.55;
        const w = Math.max(edge * edge, radial) * gain * depolMute;
        if (w > 0.012) {
          setHisPropagationDir(tmpContribDir, s.pos, liveHisFront.pos, avPlane);
          addContrib(w, tmpContribDir, SEGMENT_FIELD_COLOR.his ?? 0xff5e6c);
          frontIntensity = Math.max(frontIntensity, w);
        }
      }

      // Late PR: AV→His penetration — orange at the node, red in the His gap corridor
      const prHisHandoff =
        opts.mark === "PR" &&
        (liveSegments.has("av") || liveSegments.has("his") || opts.active.includes("his"));
      if (chamberOk && prHisHandoff && avNearHis(avPlane, s.pos, avPlane.hisGapR * 2.4) && depolMute > 0.04) {
        const handoffT = Math.min(1, Math.max(0, (t - 0.17) / 0.055));
        if (handoffT > 0.02) {
          const frontPos = liveHisFront?.pos ?? avHisGap;
          const d = s.pos.distanceTo(frontPos);
          const edge = Math.max(0, 1 - d / 0.34);
          const w = edge * edge * (0.75 + 1.05 * handoffT) * depolMute;
          if (w > 0.01) {
            setHisPropagationDir(tmpContribDir, s.pos, frontPos, avPlane);
            const col =
              handoffT < 0.42
                ? SEGMENT_FIELD_COLOR.av ?? 0xff7a4a
                : SEGMENT_FIELD_COLOR.his ?? 0xff5e6c;
            addContrib(w, tmpContribDir, col);
            frontIntensity = Math.max(frontIntensity, w);
          }
        }
      }

      // AVRT: coherent purple tube field around the live Kent front (fills gaps the
      // anisotropic wake can miss on the lowered mitral-groove path).
      if (chamberOk && isAvrt && reentryLive) {
        for (const f of fieldFronts) {
          if (f.id !== "accessory" && f.id !== "accessoryR") continue;
          const d = s.pos.distanceTo(f.pos);
          const tubeR = 0.2 + 0.16 * Math.min(1, f.progress);
          if (d > tubeR) continue;
          if (
            !s.kentCross &&
            s.nearestId !== "accessory" &&
            s.nearestId !== "accessoryR" &&
            d > tubeR * 0.65
          ) {
            continue;
          }
          const edge = Math.max(0, 1 - d / tubeR);
          const w = edge * edge * (0.85 + 0.55 * f.progress) * frontMass(f.id) * depolMute;
          if (w < 0.03) continue;
          tmpContribDir.copy(f.dir);
          if (tmpContribDir.lengthSq() < 1e-10) continue;
          projectSampleOntoWall(tmpContribDir, s);
          const col = SEGMENT_FIELD_COLOR[f.id] ?? 0xc070ff;
          addContrib(w, tmpContribDir, col);
          frontIntensity = Math.max(frontIntensity, w);
        }
      }

      // AVRT: expanding atrial shell from the Kent atrial insertion (not only the
      // pathway tip, which races on toward AV and would leave atrium dark).
      if (chamberOk && isAvrt && kentAtrialEngage && s.tissue === "atrial" && reentryLive) {
        const origins: THREE.Vector3[] = [];
        if (kentAtrialOrigin) origins.push(kentAtrialOrigin);
        for (const f of kentAtrialFronts) origins.push(f.pos);
        if (!origins.length && kentAtrialOrigin) origins.push(kentAtrialOrigin);
        // Thin traveling ring from the insert — grows with VA progress
        const radius = 0.16 + 0.78 * kentAtrialProgress;
        const ringW = 0.11 + 0.04 * kentAtrialProgress;
        let bestShell = 0;
        for (const origin of origins) {
          const d = s.pos.distanceTo(origin);
          if (d > radius + ringW) continue;
          // Prefer the expanding ring; keep a soft fill inside so purple doesn't blink off
          const ahead = d - radius;
          const ring =
            ahead > 0
              ? Math.exp(-(ahead * ahead) / (2 * ringW * ringW))
              : Math.exp(-(ahead * ahead) / (2 * (ringW * 1.6) * (ringW * 1.6))) * 0.55;
          if (ring > bestShell) {
            bestShell = ring;
            tmpOutward.copy(s.pos).sub(origin);
          }
        }
        const w = bestShell * (0.55 + 1.15 * kentAtrialProgress) * frontMass(kentPurpleId);
        if (w > 0.02 && tmpOutward.lengthSq() > 1e-10) {
          tmpContribDir.copy(tmpOutward);
          projectSampleOntoWall(tmpContribDir, s);
          clampAv(s.pos, tmpContribDir, true);
          addContrib(w, tmpContribDir, kentPurpleHex);
          frontIntensity = Math.max(frontIntensity, w);
        }
      }

      // Bead ↔ myocardium coupling: every live conduction circle emits a radial field
      // into nearby wall (Purkinje–myocyte / tract–myocardium junction). This is the
      // physiologic link — LAT alone must not paint a disconnected sheet.
      let beadCoupling = 0;
      if (chamberOk && fieldFronts.length && depolMute > 0.04) {
        const wantAtrial = s.tissue === "atrial";
        for (const f of fieldFronts) {
          const frontIsAtrial = f.atrial || isAtrialFrontId(f.id);
          const isAccessoryFront = f.id === "accessory" || f.id === "accessoryR";
          if (frontIsAtrial) {
            if (!atrialSourceMayDriveSample(s, accessoryLive, avNodeLive, avPlane)) continue;
          } else if (wantAtrial && f.id !== "av" && f.id !== "his" && !isAccessoryFront) {
            continue;
          }
          if (
            wantAtrial !== frontIsAtrial &&
            f.id !== "his" &&
            f.id !== "av" &&
            !isAccessoryFront &&
            !(accessoryLive && s.kentCross)
          ) {
            continue;
          }
          if (ventricularPaced && !wantAtrial && (isLeftHpsId(f.id) || isRightHpsId(f.id))) continue;
          if (isLeftHpsId(f.id) && s.canon.x < -0.05) continue;
          if (isRightHpsId(f.id) && s.canon.x > -0.02) continue;
          const d = s.pos.distanceTo(f.pos);
          const R =
            frontIsAtrial || f.id === "flutter"
              ? 0.17
              : isLeftHpsId(f.id) || isRightHpsId(f.id)
                ? 0.22
                : f.id === "his"
                  ? 0.15
                  : isAccessoryFront
                    ? 0.2
                    : 0.14;
          const c = Math.exp(-(d * d) / (2 * R * R));
          if (c < 0.02) continue;
          if (c > beadCoupling) beadCoupling = c;
          tmpContribDir.copy(s.pos).sub(f.pos);
          if (tmpContribDir.lengthSq() < 1e-10) tmpContribDir.copy(f.dir);
          else tmpContribDir.normalize();
          projectSampleOntoWall(tmpContribDir, s);
          if (s.tissue === "ventricular" && !isAccessoryFront) {
            biasVentricularApexward(tmpContribDir, s, avPlane);
            projectSampleOntoWall(tmpContribDir, s);
          }
          if (frontIsAtrial && !(accessoryLive && s.kentCross)) {
            clampAv(s.pos, tmpContribDir, true);
          }
          const col = isAccessoryFront
            ? SEGMENT_FIELD_COLOR[f.id] ?? 0xc070ff
            : chamberLockedFieldColor(s.canon, f.color, f.id, blockedChamber);
          const emit = c * (1.35 + 0.4 * Math.min(1, f.progress)) * depolMute;
          addContrib(emit, tmpContribDir, col);
          frontIntensity = Math.max(frontIntensity, emit);
        }
      }

      // 2) Myocardial LAT wake — only behind activation, and only as residual once
      // the conduction beads have seeded the wall (not a second independent crest).
      if (
        chamberOk &&
        depolMute > 0.04 &&
        s.tissue === "ventricular" &&
        mapSt &&
        mapSt.lat < 1e8 &&
        delayedAge >= -0.02
      ) {
        const localPvc =
          fromMyoFocus && focusTissue === "ventricular" && shellReached
            ? Math.min(1, Math.max(0, 1 - focusLocalAge * 4))
            : 0;
        // Thin droplet crest — same both sides; no early free-wall fill
        const waveW = blockTerritory
          ? 0.09
          : leftComplete || rightComplete
            ? 0.075
            : isReentry
              ? 0.058
              : 0.05;
        const env = activationWavefront(delayedAge, waveW) * (1 - 0.85 * localPvc);
        const fiber =
          mapSt.originSegmentId != null ? frontMass(mapSt.originSegmentId) : frontMass(s.nearestId);
        const sideBal = hpsFieldBalance(mapSt.originSegmentId ?? s.nearestId);
        // Live beads own the crest; LAT is a fading wake attached behind them.
        const liveVentFronts = fieldFronts.some((f) => !f.atrial && !isAtrialFrontId(f.id));
        const myoScale = liveVentFronts
          ? frontIntensity > 0.1
            ? 0.18
            : delayedAge > 0.04
              ? 0.32
              : 0.06
          : isAvrt && frontIntensity > 0.18
            ? 0.32
            : frontIntensity > 0.35
              ? 0.55
              : 1;
        const myoW = env * (blockTerritory ? 1.1 : 1) * fiber * sideBal * myoScale * depolMute;
        if (myoW > 0.015) {
          // Direction = LAT gradient toward later tissue (the traveling front itself)
          if (mapSt.depolDir.lengthSq() > 1e-10) tmpContribDir.copy(mapSt.depolDir);
          else tmpContribDir.copy(s.dir);
          if (tmpContribDir.lengthSq() > 1e-10) tmpContribDir.normalize();
          projectSampleOntoWall(tmpContribDir, s);
          biasVentricularApexward(tmpContribDir, s, avPlane);
          // BBB teaching: gentle bias across the septum without remixing the front
          if (anat) {
            /* LAT gradient already crosses the septum toward the blocked chamber */
          } else if (leftComplete && !rightComplete && s.canon.x > -0.08) {
            tmpContribDir.x += 0.35;
            if (tmpContribDir.lengthSq() > 1e-10) tmpContribDir.normalize();
          } else if (rightComplete && !leftComplete && s.canon.x < 0.08) {
            tmpContribDir.x -= 0.35;
            if (tmpContribDir.lengthSq() > 1e-10) tmpContribDir.normalize();
          }
          projectSampleOntoWall(tmpContribDir, s);
          const originHex = chamberLockedFieldColor(
            s.canon,
            mapSt.originColor || SEGMENT_FIELD_COLOR[mapSt.originSegmentId!] || s.nearestColor,
            mapSt.originSegmentId,
            blockedChamber,
          );
          // NSR only: don't let contralateral origin paint free wall.
          // BBB: intact-side origin MUST paint the blocked chamber as it fills.
          const wrongChamberMyo =
            !blockedChamber &&
            ((!septalSample &&
              s.canon.x > 0.1 &&
              isRightHpsId(mapSt.originSegmentId)) ||
              (!septalSample &&
                s.canon.x < -0.1 &&
                isLeftHpsId(mapSt.originSegmentId)));
          if (!wrongChamberMyo) {
            addContrib(myoW, tmpContribDir, originHex);
            pathDrive = Math.max(pathDrive, myoW);
          }
        }
      } else if (chamberOk && depolMute > 0.04 && s.tissue === "atrial") {
        // AFib: skip pathway atrial LAT — pink PV wave is the field driver
        // AVRT: mute sinus / Bachmann atrial LAT; Kent fronts drive partial atrium
        const muteAtrialLat =
          (isAfib && fromMyoFocus) ||
          (isAvrt && (s.nearestId === "sa" || s.nearestId === "internodal"));
        const liveAtrialFronts = fieldFronts.some(
          (f) => f.atrial || isAtrialFrontId(f.id) || f.id === "av" || f.id === "accessory" || f.id === "accessoryR",
        );
        if (
          !muteAtrialLat &&
          atrialSourceMayDriveSample(s, accessoryLive, avNodeLive, avPlane)
        ) {
          const env = activationWavefront(delayedAge, 0.048);
          // With live atrial beads, LAT is wake only — crest stays on the circle.
          const latScale = liveAtrialFronts
            ? frontIntensity > 0.08
              ? 0.2
              : delayedAge > 0.03
                ? 0.35
                : 0.08
            : 0.95;
          if (env > 0.015 && (groupOk || frontIntensity > 0.05)) {
            if (mapSt && mapSt.depolDir.lengthSq() > 1e-10) tmpContribDir.copy(mapSt.depolDir);
            else {
              tmpContribDir.copy(s.dir);
              if (lmLive?.reverse) tmpContribDir.negate();
            }
            projectSampleOntoWall(tmpContribDir, s);
            if (!(accessoryLive && s.kentCross)) {
              clampAv(s.pos, tmpContribDir, true);
            }
            addContrib(env * latScale * frontMass(s.nearestId) * depolMute, tmpContribDir, tissueColor);
            pathDrive = Math.max(pathDrive, env * latScale);
          }
        }
      }

      // 3) Refractory plateau — tissue is activated; hold a dim droplet remnant until recovery.
      // Without this the field snaps off after the crest instead of physiologic refractory.
      // Only engage once the traveling crest has passed (don't flatten the droplet).
      if (
        chamberOk &&
        inRefractory &&
        depolMute > 0.15 &&
        frontIntensity < 0.2 &&
        delayedAge > 0.06 &&
        (s.tissue === "ventricular" || s.tissue === "atrial")
      ) {
        const plateauFrac = Math.max(0, 1 - delayedAge / apdSpanLocal);
        const plateauW =
          (s.tissue === "ventricular" ? 0.22 : 0.14) * (0.45 + 0.55 * plateauFrac) * depolMute;
        if (mapSt.depolDir.lengthSq() > 1e-10) tmpContribDir.copy(mapSt.depolDir);
        else tmpContribDir.copy(s.dir);
        projectSampleOntoWall(tmpContribDir, s);
        if (s.tissue === "ventricular") biasVentricularApexward(tmpContribDir, s, avPlane);
        projectSampleOntoWall(tmpContribDir, s);
        if (tmpContribDir.lengthSq() > 1e-10) tmpContribDir.normalize();
        const plateauColor = chamberLockedFieldColor(
          s.canon,
          s.tissue === "atrial" ? tissueColor : mapSt.originColor || s.nearestColor,
          mapSt.originSegmentId ?? s.nearestId,
          blockedChamber,
        );
        addContrib(plateauW, tmpContribDir, plateauColor);
        pathDrive = Math.max(pathDrive, plateauW);
      }

      // 4) Recovery wavefront — only after local depol; chamber-local activation order.
      if (chamberOk && localRepol > 0.02 && hasDepolarized && lat < 1e8) {
        if (s.tissue === "ventricular") {
          const base =
            mapSt.depolDir.lengthSq() > 1e-10
              ? mapSt.depolDir
              : mapSt.repolDir.lengthSq() > 1e-10
                ? mapSt.repolDir
                : s.dir;
          fillChamberLocalRepolDir(
            tmpContribDir,
            base,
            s.dir,
            mapSt.originSegmentId ?? s.nearestId,
            s,
            avPlane,
          );
          if (tmpContribDir.lengthSq() < 1e-10) transmuralRepolDir(s.pos, tmpContribDir);
        } else {
          if (mapSt.repolDir.lengthSq() > 1e-10) tmpContribDir.copy(mapSt.repolDir);
          else if (mapSt.depolDir.lengthSq() > 1e-10) tmpContribDir.copy(mapSt.depolDir);
          else tmpContribDir.copy(s.dir);
          projectSampleOntoWall(tmpContribDir, s);
          if (tmpContribDir.lengthSq() > 1e-10) tmpContribDir.normalize();
        }
        addContrib(
          localRepol * (s.tissue === "ventricular" ? 1.15 : 0.7),
          tmpContribDir,
          FIELD_REPOL_GREY,
        );
        pathDrive = Math.max(pathDrive, localRepol);
      }

      // 5) Ectopy / pace / pre-excitation — same rippling shell from the focus
      const allowFocusField =
        chamberOk &&
        fromMyoFocus &&
        !!focusDir &&
        !(localRepol > 0.35 && s.tissue === "ventricular");
      if (allowFocusField && focusDir) {
        const ageForEnv = fromMyoFocus ? focusLocalAge : depolAge;
        const kentFocus = focusColor === 0xc070ff || focusColor === 0xa060e8;
        const env = activationWavefront(
          ageForEnv,
          isAfib && focusTissue === "atrial" ? 0.05 : kentFocus ? 0.07 : 0.058,
        );
        const fw =
          Math.max(env, engagedTract && !isAvrt ? 0.12 * activationWavefront(ageForEnv, 0.1) : 0) *
          (shellReached || (isAfib && focusTissue === "atrial") ? 1 : 0) *
          depolMute;
        if (fw > 0.015) {
          const col = focusColor ?? (kentFocus ? 0xc070ff : 0xff8844);
          if (
            focusTissue === "ventricular" &&
            mapSt.depolDir.lengthSq() > 1e-10 &&
            mapSt.lat < 1e8
          ) {
            tmpContribDir.copy(mapSt.depolDir);
            projectSampleOntoWall(tmpContribDir, s);
            addContrib(fw * (kentFocus ? 1.45 : 1.25), tmpContribDir, col);
          } else {
            addContrib(
              fw * (isAfib && focusTissue === "atrial" ? 1.35 : kentFocus ? 1.4 : 1.2),
              focusDir,
              col,
            );
          }
          pvcDrive = fw;
        }
      }
      if (
        chamberOk &&
        engagedTract &&
        !inRefractory &&
        localRepol < 0.35 &&
        !(isAfib && focusTissue === "atrial") &&
        !isAvrt
      ) {
        // Late Purkinje engage after PVC — use tract tangent (traveling), not radial
        tmpContribDir.copy(s.dir);
        addContrib(0.28 * depolMute, tmpContribDir, focusColor ?? s.nearestColor);
        pvcDrive = Math.max(pvcDrive, 0.28 * depolMute);
      }

      // Ectopy: mute remapped pathway ahead of the shell
      if (anyEctopyWave && !shellReached && !fromMyoFocus && localRepol < 0.2) {
        const atrialWave = hasActiveAtrialFocus;
        if ((atrialWave && s.tissue === "atrial") || (!atrialWave && s.tissue === "ventricular")) {
          // A paced atrium is captured from the lead tip, not from the SA-origin tracts.
          if (frontIntensity < 0.14 || (isPaced && atrialWave)) {
            tmpFieldAcc.set(0, 0, 0);
            totalW = 0;
            bestW = 0;
          }
        }
      }

      // Anterograde AV-plane rules:
      // - Ventricular field must not float above the fibrous plane (except His corridor)
      // - Atrial field must not cross into ventricle except AV-node gap or accessory
      const allowAvCross =
        accessoryLive ||
        preExLive ||
        (fromMyoFocus && focusTissue === "ventricular") ||
        opts.finding === "vt" ||
        opts.finding === "vtMonoLbbb" ||
        opts.finding === "vtMonoRbbb" ||
        opts.finding === "vtPoly" ||
        opts.finding === "torsades" ||
        opts.finding === "vfCoarse" ||
        opts.finding === "vfFine";
      const aboveAvPlane = s.avSide < -0.005;
      const belowAvPlane = s.avSide > 0.01;
      const inHisCorridor = avNearHis(avPlane, s.pos, avPlane.hisGapR * 2.4);
      const junctionBlocked =
        !allowAvCross &&
        aboveAvPlane &&
        (s.tissue === "ventricular" ||
          s.nearestId === "rbb" ||
          s.nearestId === "lbb" ||
          s.nearestId === "lbba" ||
          s.nearestId === "lbbp" ||
          s.nearestId === "purkinjeL" ||
          s.nearestId === "purkinjeR") &&
        !inHisCorridor &&
        !hisWaveLocal;
      // Atrial-colored / atrial-sourced field on ventricular free wall → kill
      const atrialLeakBlocked =
        !allowAvCross &&
        belowAvPlane &&
        s.tissue === "ventricular" &&
        !inHisCorridor &&
        !(avNodeLive && (s.nearestId === "av" || s.nearestId === "his") && inHisCorridor) &&
        (isAtrialFieldColor(bestColor) ||
          s.nearestId === "sa" ||
          s.nearestId === "internodal" ||
          s.nearestId === "flutter" ||
          s.nearestId === "myocardiumA");
      // Only mute the razor-thin free-wall band glued to the fibrous plane
      // (sideways ring). Basal ventricular field below that stays live.
      const basalRingBlocked =
        s.tissue === "ventricular" &&
        !septalSample &&
        s.avSide < 0.07 &&
        s.avSide > -0.02 &&
        !inHisCorridor &&
        !hisWaveLocal;
      if (junctionBlocked || atrialLeakBlocked || basalRingBlocked) {
        tmpFieldAcc.set(0, 0, 0);
        totalW = 0;
        bestW = 0;
      }

      // Ventricular shell grid: pull the local resultant toward the smoothed LAT
      // wavefront so each point shows one organized force (conduction → refractory),
      // not a pile of conflicting arrow directions.
      if (
        s.tissue === "ventricular" &&
        mapSt.lat < 1e8 &&
        mapSt.depolDir.lengthSq() > 1e-10 &&
        localRepol < 0.22 &&
        totalW > 1e-4 &&
        !isVf &&
        !hisWaveLocal &&
        !junctionBlocked &&
        !basalRingBlocked
      ) {
        const mag = tmpFieldAcc.length();
        tmpPathDir.copy(mapSt.depolDir);
        projectSampleOntoWall(tmpPathDir, s);
        if (mag > 1e-6) {
          tmpFieldAcc
            .normalize()
            .lerp(tmpPathDir, 0.65)
            .normalize()
            .multiplyScalar(mag);
        } else {
          tmpFieldAcc.copy(tmpPathDir).multiplyScalar(totalW * 0.55);
        }
      }

      // Resultant magnitude at this sample (physiologic local field strength)
      let targetMag = 0;
      if (chamberOk && !junctionBlocked && !atrialLeakBlocked && !basalRingBlocked && totalW > 1e-4) {
        const vecMag = tmpFieldAcc.length();
        targetMag = Math.min(1.4, vecMag * 0.75 + totalW * 0.28);
      }
      // Refractory floor: once activated, keep a dim hold through APD even if wakes die
      if (
        chamberOk &&
        !junctionBlocked &&
        !atrialLeakBlocked &&
        !basalRingBlocked &&
        inRefractory &&
        targetMag < 0.14
      ) {
        const plateauFrac = Math.max(0, 1 - delayedAge / apdSpanLocal);
        // Ventricles stay quiet behind the crest so the moving front is the bright band.
        const floor = s.tissue === "ventricular" ? 0.03 : 0.09;
        targetMag = Math.max(targetMag, floor * (0.5 + 0.5 * plateauFrac));
      }

      // Fibrillation: each focus keeps re-emitting wavelets that roll across the
      // ventricular wall, so patches light and recover out of step with each other.
      if (isVf) {
        let wave = 0;
        if (s.tissue === "ventricular") {
          for (let fi = 0; fi < liveFoci.length; fi++) {
            const f = liveFoci[fi]!;
            // Slightly different cycle lengths per wavelet keep the pattern from repeating.
            const period = vfPeriod * (1 + 0.17 * fi);
            const ph = (t - fi * vfPeriod * 0.37 - f.distances[si]! * period * 0.9) / period;
            const u = ph - Math.floor(ph);
            if (u < 0.45) wave = Math.max(wave, 1 - u / 0.45);
          }
        }
        targetMag = (opts.finding === "vfFine" ? 0.34 : 0.62) * wave;
      } else if (anat && isAfib && s.tissue === "atrial") {
        // Atrial fibrillation radiates from the pulmonary-vein focus, not the internodal tracts.
        if (fromMyoFocus && shellReached && focusDir) {
          const age = focusLocalAge;
          if (age < 0.02) targetMag = 0.95;
          else if (age < 0.09) targetMag = 0.48;
          else targetMag = 0.12;
        } else targetMag = 0;
      } else if (!isVf && lat < 1e8 && s.tissue === "ventricular") {
        const age = fieldAge(t, lat, longCycle);
        const recAge = recovery < 1e8 ? fieldAge(t, recovery, longCycle) : -1;
        const cover = ventricularBlanket(age / ventPaperK, recAge / ventPaperK);
        const liveVentFronts = fieldFronts.some((f) => !f.atrial && !isAtrialFrontId(f.id));
        if (liveVentFronts) {
          // Crest from the bead; cover is the plateau/T fade attached behind it.
          const crest = Math.max(frontIntensity, beadCoupling * 1.25);
          const wake =
            delayedAge > 0
              ? cover * (0.55 + 0.45 * Math.min(1, delayedAge / 0.08)) * (1 - Math.min(0.75, beadCoupling))
              : 0;
          targetMag = Math.max(crest, wake);
          if (delayedAge < -0.004 && beadCoupling < 0.05 && frontIntensity < 0.05) {
            targetMag *= 0.08;
          }
        } else {
          // Beads gone — keep the plateau → T fade (do not snap off at end of QRS).
          targetMag = cover;
        }
        // Grey recovery continues the fade instead of replacing it abruptly.
        if (localRepol > 0.02) {
          targetMag = Math.max(targetMag, localRepol * 0.85);
        }
      } else if (anat && !isVf && lat < 1e8 && s.tissue === "atrial") {
        const age = fieldAge(t, lat, longCycle);
        // Short APD, but ease out of the plateau so the atrium doesn't pop off.
        const apd = Math.max(0.08, (recovery < 1e8 ? recovery : lat + 0.12) - lat);
        if (!Number.isFinite(age) || age < -0.008) targetMag = 0;
        else if (age < 0.035) targetMag = 0.55 + 0.45 * Math.min(1, (age + 0.008) / 0.04);
        else if (age < apd - 0.05) targetMag = 0.34;
        else if (age < apd + 0.08) {
          // Smooth handoff into Ta — no hard drop at APD.
          const u = (age - (apd - 0.05)) / 0.13;
          const ease = 1 - Math.min(1, Math.max(0, u));
          targetMag = 0.34 * ease * ease;
        } else targetMag = 0;
        // Blend in the short Ta envelope so grey recovery continues the fade.
        if (localRepol > 0.02) {
          targetMag = Math.max(targetMag, localRepol * 0.55);
        }
        const liveAtrialFronts = fieldFronts.some(
          (f) => f.atrial || isAtrialFrontId(f.id) || f.id === "av",
        );
        if (liveAtrialFronts) {
          const crest = Math.max(frontIntensity, beadCoupling * 1.2);
          targetMag = Math.max(targetMag * (crest > 0.05 ? 0.25 : 0.55), Math.min(1.25, crest * 1.35));
        }
      }

      // Hard causal gate: tissue ahead of LAT stays dark unless a live bead is coupling
      // into it (the circle is the physiologic initiator).
      const liveConductionWave = frontIntensity > 0.02 || beadCoupling > 0.03;
      const waitingForVentricularArrival =
        s.tissue === "ventricular" &&
        lat < 1e8 &&
        delayedAge < 0 &&
        !liveConductionWave;
      if (waitingForVentricularArrival && !isVf) {
        targetMag = 0;
      } else if (liveConductionWave) {
        // Field crest locked to the bead — continuous with the circle on the fibre.
        targetMag = Math.max(targetMag, Math.min(1.35, Math.max(frontIntensity, beadCoupling) * 1.5));
      }

      // Smooth toward target: crest rises with the bead; chamber fade is slower (ST→T→TP).
      const pastRecovered =
        lat < 1e8 &&
        t > recovery + (s.tissue === "atrial" ? 0.06 : 0.18) &&
        localRepol < 0.04 &&
        targetMag < 0.03;
      if (targetMag > s.glow) {
        s.glow += (targetMag - s.glow) * (liveConductionWave ? 0.96 : s.tissue === "ventricular" ? 0.8 : 0.5);
      } else if (waitingForVentricularArrival && s.tissue === "ventricular") {
        s.glow += (targetMag - s.glow) * 0.18;
        s.glow *= 0.94;
      } else if (s.tissue === "ventricular") {
        // Crest can move; whole-chamber fade-out follows recovery, not a hard cut.
        const fade = liveConductionWave ? 0.62 : localRepol > 0.04 ? 0.22 : 0.16;
        s.glow += (targetMag - s.glow) * fade;
      } else if (s.tissue === "atrial") {
        s.glow += (targetMag - s.glow) * (pastRecovered ? 0.3 : 0.26);
        if (pastRecovered) s.glow *= 0.95;
      } else if (inRefractory) s.glow += (targetMag - s.glow) * 0.2;
      else s.glow += (targetMag - s.glow) * (pastRecovered ? 0.2 : 0.16);
      if (pastRecovered && s.tissue === "ventricular") s.glow *= 0.97;
      if (!chamberOk || junctionBlocked || atrialLeakBlocked || basalRingBlocked) s.glow *= isReentry ? 0.9 : 0.88;
      if (s.glow < 0.0025) s.glow = 0;

      // Soft handoff weight — only when this sample has local PVC drive (not global)
      const blendTarget =
        pathDrive + pvcDrive < 1e-4
          ? s.pvcBlend * 0.92
          : pvcDrive / (pathDrive + pvcDrive + 1e-6);
      s.pvcBlend = s.pvcBlend * 0.88 + blendTarget * 0.12;
      if (!chamberOk) s.pvcBlend *= 0.94;
      // AVRT / paced: never PVC-orange blend (paced uses lead color via focus contrib).
      // Stimulate keeps the blend so its wave reads in the stim color.
      if (isAvrt || (isPaced && !stimLive)) s.pvcBlend = 0;

      const intensity = s.glow;
      const show = intensity > 0.028;

      let dir = tmpPathDir;
      if (isAfib && s.tissue === "atrial" && focusDir) {
        dir.copy(focusDir);
      } else if (tmpFieldAcc.lengthSq() > 1e-8) {
        dir.copy(tmpFieldAcc).normalize();
      } else if (localRepol > 0.08 && s.tissue === "ventricular") {
        fillChamberLocalRepolDir(
          dir,
          mapSt.depolDir.lengthSq() > 1e-10 ? mapSt.depolDir : mapSt.repolDir,
          s.dir,
          mapSt.originSegmentId ?? s.nearestId,
          s,
          avPlane,
        );
      } else if (mapSt && mapSt.lat < 1e8 && mapSt.depolDir.lengthSq() > 1e-10) {
        dir.copy(mapSt.depolDir);
      } else {
        dir.copy(s.dir);
      }
      if (dir.lengthSq() > 1e-10) {
        if (hisWaveLocal && liveHisFront) {
          setHisPropagationDir(dir, s.pos, liveHisFront.pos, avPlane);
        } else if (isVf) {
          const rate = opts.finding === "vfFine" ? 23 : 11;
          const phase =
            t * Math.PI * 2 * rate +
            s.canon.x * 8.7 +
            s.canon.y * 6.1 +
            s.canon.z * 10.3;
          tmpOutward.set(
            Math.sin(phase * 1.13),
            Math.cos(phase * 0.83 + s.canon.z * 4),
            Math.sin(phase * 1.47 + s.canon.x * 5),
          );
          projectSampleOntoWall(tmpOutward, s);
          if (tmpOutward.lengthSq() > 1e-10) {
            tmpOutward.normalize();
            dir.lerp(tmpOutward, opts.finding === "vfFine" ? 0.9 : 0.68).normalize();
          }
        } else if (anat && s.tissue === "ventricular") {
          if (lat < 1e8 && (delayedAge > -0.03 || localRepol > 0.02)) {
            // The wave radiates from the fibre that reached this spot, across the
            // wall. Cell-to-cell recovery runs back toward that source.
            const hpsOrigin =
              mapSt.originSegmentId === "his" ||
              isLeftHpsId(mapSt.originSegmentId) ||
              isRightHpsId(mapSt.originSegmentId);
            const lateChamber =
              (blockedChamber === "left" && s.canon.x > 0.04) ||
              (blockedChamber === "right" && s.canon.x < -0.04);
            const cellToCell = !hpsOrigin || lateChamber || awaitingBlockFill;
            const recovering = localRepol > 0.1;
            const vtFromFocus =
              opts.finding === "vt" ||
              opts.finding === "vtMonoLbbb" ||
              opts.finding === "vtMonoRbbb" ||
              opts.finding === "vtPoly" ||
              opts.finding === "torsades";
            const wave = actMap.waveDir?.[si];
            if (vtFromFocus && focusDir) dir.copy(focusDir);
            else if (wave && wave.lengthSq() > 1e-8) dir.copy(wave);
            else if (mapSt.depolDir.lengthSq() > 1e-10) {
              dir.copy(mapSt.depolDir);
              projectSampleOntoWall(dir, s);
            }
            if (recovering && cellToCell && dir.lengthSq() > 1e-10) dir.negate();
            if (dir.lengthSq() < 1e-10) dir.copy(s.outward);
            else dir.normalize();
          } else {
            projectSampleOntoWall(dir, s);
            if (septalSample) {
              dir.addScaledVector(s.outward, -dir.dot(s.outward));
              if (dir.lengthSq() > 1e-10) dir.normalize();
            }
          }
        } else if (s.tissue === "ventricular") {
          projectSampleOntoWall(dir, s);
          if (localRepol < 0.12) biasVentricularApexward(dir, s, avPlane);
          projectSampleOntoWall(dir, s);
        }
        // Free-wall ventricle: keep LAT trajectory; clip length at the fibrous plane
        // instead of flattening the direction "down"/parallel to the plane.
        const freeWallVent =
          s.tissue === "ventricular" && !septalSample && s.avSide > 0.005;
        if (!freeWallVent) {
          clampAv(s.pos, dir, !allowAvCross);
        }
        // Hold the activation direction through the plateau. Arrows only reorient when
        // a strong new wavefront arrives or true recovery begins — not from weak LAT noise.
        const align = s.dirSmooth.lengthSq() > 1e-8 ? s.dirSmooth.dot(dir) : 1;
        const strongNew =
          bestW > 0.2 ||
          frontIntensity > 0.16 ||
          localRepol > 0.14 ||
          (fromMyoFocus && pvcDrive > 0.16) ||
          // On the myocardial activation front itself
          (delayedAge >= -0.04 && delayedAge < 0.08 && targetMag > 0.12);
        const inPlateau =
          inRefractory &&
          s.glow > 0.04 &&
          localRepol < 0.08 &&
          targetMag < 0.2;
        let lerpT: number;
        if (isVf) {
          lerpT = opts.finding === "vfFine" ? 0.82 : 0.5;
        } else if (!anat && inPlateau && !strongNew) {
          // Refractory: hold the activation direction — don't wander
          dir.copy(s.dirSmooth);
          lerpT = 0.04;
        } else if (!anat && align < -0.3 && !strongNew && s.glow > 0.1) {
          // Large opposing flip without a dominant new source — reject
          dir.copy(s.dirSmooth);
          lerpT = 0.05;
        } else {
          lerpT = show ? (strongNew ? 0.32 : 0.12) : 0.05;
        }
        if (hisWaveLocal) lerpT = 0.9;
        // Anatomic wall dipoles have one axis per sample — appear on it, don't swing in.
        else if (anat && s.tissue === "ventricular" && !isVf) lerpT = show ? Math.max(lerpT, 0.45) : 1;
        s.dirSmooth.lerp(dir, lerpT);
        if (s.dirSmooth.lengthSq() > 1e-8) s.dirSmooth.normalize();
        dir = s.dirSmooth;
        // Same free-wall exception as above — length clip handles the plane.
        if (!allowAvCross && !freeWallVent) clampAv(s.pos, dir, true);
      }

      const kentPurple = SEGMENT_FIELD_COLOR.accessory ?? 0xc070ff;
      // Purple wherever Kent dominates locally along the groove / tube
      const kentDrivingLocal =
        isAvrt &&
        ((bestW > 0.015 && isKentFieldColor(bestColor)) ||
          (accessoryLive &&
            s.kentCross &&
            isKentFieldColor(bestColor) &&
            bestW > 0.01) ||
          (fromMyoFocus &&
            focusColor != null &&
            isKentFieldColor(focusColor) &&
            (s.kentCross ||
              s.nearestId === "accessory" ||
              s.nearestId === "accessoryR")));

      // Color follows local dominant source (green HPS stays green; Kent stays purple)
      let displayColor: number;
      if (kentDrivingLocal) {
        displayColor = kentPurple;
        s.colorSmooth.lerp(tmpWaveColor.setHex(displayColor), show ? 0.3 : 0.1);
        displayColor = s.colorSmooth.getHex();
      } else if (isAvrt) {
        displayColor =
          bestW > 0.02
            ? bestColor
            : s.tissue === "ventricular" && mapSt.lat < 1e8 && mapSt.originColor
              ? mapSt.originColor
              : s.nearestColor;
        // Never let PVC-orange bleed into AVRT
        if (isEctopyFieldColor(displayColor)) {
          displayColor =
            s.tissue === "ventricular" && mapSt.lat < 1e8 && mapSt.originColor
              ? mapSt.originColor
              : s.nearestColor;
        }
        s.colorSmooth.lerp(tmpWaveColor.setHex(displayColor), show ? 0.28 : 0.1);
        displayColor = s.colorSmooth.getHex();
      } else {
        let pathColor =
          localRepol > 0.12 && !isAfib && bestColor === FIELD_REPOL_GREY
            ? FIELD_REPOL_GREY
            : localRepol > bestW * 0.85 && localRepol > 0.1 && !isAfib
              ? FIELD_REPOL_GREY
              : bestW > 0.02 && !isEctopyFieldColor(bestColor)
                ? bestColor
                : s.tissue === "ventricular" && mapSt.lat < 1e8 && mapSt.originColor
                  ? mapSt.originColor
                  : tissueColor;
        if (
          s.tissue === "ventricular" &&
          isAtrialFieldColor(pathColor) &&
          !accessoryLive &&
          !(avNodeLive && inHisCorridor && (s.nearestId === "av" || s.nearestId === "his"))
        ) {
          pathColor =
            mapSt.lat < 1e8 && mapSt.originColor && !isAtrialFieldColor(mapSt.originColor)
              ? mapSt.originColor
              : isAtrialFieldColor(s.nearestColor)
                ? 0x7ad4ff
                : s.nearestColor;
        }
        if (s.tissue === "ventricular" && pathColor !== FIELD_REPOL_GREY && localRepol < 0.12) {
          pathColor = chamberLockedFieldColor(
            s.canon,
            pathColor,
            mapSt.originSegmentId ?? s.nearestId,
            blockedChamber,
          );
        }
        const ectopyHex =
          focusColor && !isKentFieldColor(focusColor)
            ? focusColor
            : isEctopyFieldColor(bestColor) && !isKentFieldColor(bestColor)
              ? bestColor
              : 0xff8844;
        // Muscle captured by the stimulate site shows the stim color until it recovers.
        const blend = localRepol > 0.2 ? 0 : focusIsStim && fromMyoFocus ? 1 : Math.min(1, Math.max(0, s.pvcBlend));
        const targetCol = tmpWaveColor.setHex(pathColor).lerp(tmpEctopyColor.setHex(ectopyHex), blend);
        s.colorSmooth.lerp(targetCol, liveConductionWave ? 0.82 : show ? 0.22 : 0.08);
        displayColor = s.colorSmooth.getHex();
      }

      // Mech drive from the same activation the field uses (before glow clear).
      if (s.tissue === "atrial") {
        const a =
          localRepol > 0.12
            ? intensity * Math.max(0, 1 - localRepol)
            : intensity;
        atrialMechSum += Math.min(1, Math.max(0, a));
        atrialMechN++;
      } else if (s.tissue === "ventricular") {
        const v =
          localRepol > 0.15
            ? intensity * Math.max(0, 1 - localRepol * 0.85)
            : intensity;
        ventMechSum += Math.min(1, Math.max(0, v));
        ventMechN++;
      }

      s.arrow.visible = false;
      s.ball.visible = false;
      if (!fieldGroup.visible) {
        s.glow = 0;
        s.pvcBlend = 0;
      }

    }

    paintBlanket();
    // Electromechanical delay: muscle shortens tens of ms after it is captured.
    const capturedSince = (tissue: "atrial" | "ventricular"): boolean | null => {
      const leads = liveFoci.filter((f) => f.tissue === tissue);
      const emDelay = (tissue === "atrial" ? 0.02 : 0.03) / Math.max(0.25, cycleSec);
      return leads.length ? leads.some((f) => f.since >= emDelay) : null;
    };
    const atrialPaced = isPaced ? capturedSince("atrial") : null;
    const ventPaced = isPaced ? capturedSince("ventricular") : null;
    applyMechDrive(
      opts,
      {
        atrial: atrialMechN > 0 ? atrialMechSum / atrialMechN : 0,
        ventricular: ventMechN > 0 ? ventMechSum / ventMechN : 0,
      },
      // VVI strip has no P waves: without an atrial lead the atria stay still.
      isPaced ? { atrial: atrialPaced ?? false, ventricular: ventPaced ?? true } : undefined,
    );
  }

  function update(opts: {
    mark: CycleMark;
    active: SegmentId[];
    finding: FindingId;
    tCycle: number;
    cycleSec?: number;
    leads?: Partial<Record<LeadId, number>>;
    branches?: BranchWindow[];
    fronts?: ActiveFront[];
    ectopyFocus?: MyocardialFocusOpts | MyocardialFocusOpts[] | null;
    preExcitation?: PreExcitationOpts | null;
    lesionIds?: SegmentId[];
  }) {
    if (!fieldGroup.visible) {
      for (const b of blanketMeshes) b.mesh.visible = false;
      for (const m of focusMarkers) m.visible = false;
      for (const r of focusRings) r.visible = false;
      for (const s of samples) {
        s.arrow.visible = false;
        s.ball.visible = false;
      }
      // Still refresh contraction drive from beads / cycle phase.
      applyMechDrive(opts, { atrial: 0, ventricular: 0 });
      return;
    }
    updatePhysiologic(opts);
  }

  return {
    root,
    setFieldVisible: (v: boolean) => {
      fieldGroup.visible = v;
      if (!v) for (const b of blanketMeshes) b.mesh.visible = false;
    },
    bindFieldShell,
    getQrsDurationSec: (cycleSec: number) =>
      Math.max(0.06, Math.min(0.28, lastQrsFrac * Math.max(0.25, cycleSec))),
    getQrsFrac: () => lastQrsFrac,
    getPassiveEngage: () => ({ ...passiveEngage }),
    getMechDrive: () => ({ atrial: mechAtrial, ventricular: mechVentricular }),
    update,
  };
}
