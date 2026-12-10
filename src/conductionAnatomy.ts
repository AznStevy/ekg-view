import * as THREE from "three";
import type { SegmentId } from "./findings";
import {
  branchesForFinding,
  refractoryGlow,
  effectiveImpulseWindow,
  impulseBallVisible,
  impulseTipHoldFrac,
  isAtrialSeg,
  isVentricularSeg,
  scaleIfNsrPaper,
  purkinjeLBlockedByFascicle,
  DEFAULT_PATHWAY_CURVE_LAYOUT,
  makePathwayCurveLayout,
  type PathwayCurveLayout,
  type PathwayProbePoint,
  type PurkinjeFan,
} from "./pathwayTiming";
import {
  FIELD_ELLIPSOID,
  buildSeptumWallGeometry,
  inSeptum,
  projectOntoMyocardialShell,
  projectOntoSeptum,
} from "./heartEllipsoid";
import {
  ANATOMIC_LANDMARKS,
  createAnatomicHeartGroup,
  layOnAtrialWall,
  surfaceChain,
  type HeartStyle,
  type Pt,
} from "./anatomicHeart";
import {
  seedConductionLayout,
  organicBranchPoints,
  resolveBranchPoints,
  roundSharpTractCorners,
  type BranchLayout,
  type ConductionLayout,
  type Vec3,
} from "./conductionLayout";

export {
  FIELD_ELLIPSOID,
  SEPTUM_WALL,
  SEPTUM_OVAL,
  SEPTUM_SHAPE,
  ellipsoidNorm2,
  ellipsoidNormal,
  inMyocardialShell,
  inSeptum,
  inVentricularMyocardium,
  projectOntoMyocardialShell,
  projectOntoSeptum,
  projectOntoVentricularMyocardium,
  projectOntoShellTangent,
} from "./heartEllipsoid";

export type SegmentMeta = {
  id: SegmentId;
  label: string;
  color: string;
  defaultOn: boolean;
};

export const SEGMENT_META: SegmentMeta[] = [
  { id: "sa", label: "SA node", color: "#f0c040", defaultOn: true },
  { id: "internodal", label: "Internodal tracts", color: "#e8a838", defaultOn: true },
  { id: "flutter", label: "Flutter circuit (CTI)", color: "#8a9aa8", defaultOn: false },
  { id: "av", label: "AV node", color: "#ff7a4a", defaultOn: true },
  { id: "avnrtSlow", label: "AVN slow pathway", color: "#9aa4ae", defaultOn: false },
  { id: "avnrtFast", label: "AVN fast pathway", color: "#b0b8c0", defaultOn: false },
  { id: "his", label: "Bundle of His", color: "#ff5e6c", defaultOn: true },
  { id: "rbb", label: "Right bundle", color: "#5ec8ff", defaultOn: true },
  { id: "lbb", label: "Left bundle", color: "#6ae0a8", defaultOn: true },
  { id: "lbba", label: "Left anterior fascicle", color: "#4ec890", defaultOn: true },
  { id: "lbbp", label: "Left posterior fascicle", color: "#3ab078", defaultOn: true },
  { id: "purkinjeR", label: "Purkinje (RV)", color: "#7ad4ff", defaultOn: true },
  { id: "purkinjeL", label: "Purkinje (LV)", color: "#88f0c0", defaultOn: true },
  { id: "accessory", label: "Kent (left)", color: "#c070ff", defaultOn: false },
  { id: "accessoryR", label: "Kent (right)", color: "#a060e8", defaultOn: false },
  { id: "myocardiumA", label: "Atrial myocardium", color: "#d08090", defaultOn: false },
  { id: "myocardiumV", label: "Ventricular myocardium", color: "#c06070", defaultOn: false },
];

const SEGMENT_COLORS: Record<SegmentId, number> = {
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

type PathSpec = {
  id: SegmentId;
  name: string;
  detail: string;
  points: [number, number, number][];
  radiusStart: number;
  radiusEnd: number;
  tubularSegments?: number;
  /** Radius mix along the path. Default smoothstep; smootherstep = gentler shoulders. */
  taperEase?: "smoothstep" | "smootherstep";
  /**
   * Optional exact curve (e.g. cubic Bezier). Prefer this over Catmull-Rom through
   * `points` when the tract must stay kink-free (Kent bundles).
   */
  buildCurve?: () => THREE.Curve<THREE.Vector3>;
};

type GuideTubeSpec = {
  kind?: "tube";
  name: string;
  detail: string;
  points: [number, number, number][];
  radius?: number;
  tubularSegments?: number;
};

/** Orifice / junction as a grey ring (vena cava, CS ostium). */
type GuideRingSpec = {
  kind: "ring";
  name: string;
  detail: string;
  center: [number, number, number];
  /** Axis of the vessel / orifice (out of the RA). */
  normal: [number, number, number];
  radius: number;
  tubeRadius?: number;
};

/** Septal landmark as a grey oval outline (fossa ovalis). */
type GuideOvalSpec = {
  kind: "oval";
  name: string;
  detail: string;
  center: [number, number, number];
  /** Plane normal (≈ toward LA / left). */
  normal: [number, number, number];
  /** Preferred major-axis direction (projected onto the plane). */
  majorHint: [number, number, number];
  major: number;
  minor: number;
  tubeRadius?: number;
};

type GuideSpec = GuideTubeSpec | GuideRingSpec | GuideOvalSpec;

/**
 * RA anatomic guide anchors (patient frame: +X left, +Y superior, +Z anterior).
 * Placed relative to SA / CTI / CS used by the conduction paths.
 */
/** Orifice center; SA sits on the lateral rim along the sulcus. */
const SVC_RA_CENTER: [number, number, number] = [-0.47, 0.64, 0.17];
/** Inferior RA orifice; lateral CTI starts just superior-lateral to this ring. */
const IVC_RA_CENTER: [number, number, number] = [-0.4, -0.18, 0.1];
const CS_OST_CENTER: [number, number, number] = [-0.06, -0.01, -0.16];
/** Mid interatrial septum, between AV (Koch) and superior septal flutter limb. */
const FOSSA_CENTER: [number, number, number] = [0.01, 0.26, -0.14];

/** Pulmonary vein ostia · posterior LA — primary AF trigger sites (Haissaguerre). */
export const PULMONARY_VEIN_OSTIA = [
  {
    id: "rspv",
    label: "Right superior PV",
    pos: [0.28, 0.55, -0.34] as [number, number, number],
    normal: [0.15, 0.2, -0.97] as [number, number, number],
    radius: 0.055,
  },
  {
    id: "ripv",
    label: "Right inferior PV",
    pos: [0.32, 0.34, -0.36] as [number, number, number],
    normal: [0.12, -0.05, -0.99] as [number, number, number],
    radius: 0.05,
  },
  {
    id: "lspv",
    label: "Left superior PV",
    pos: [0.58, 0.52, -0.3] as [number, number, number],
    normal: [-0.1, 0.15, -0.98] as [number, number, number],
    radius: 0.055,
  },
  {
    id: "lipv",
    label: "Left inferior PV",
    pos: [0.6, 0.32, -0.32] as [number, number, number],
    normal: [-0.12, -0.08, -0.99] as [number, number, number],
    radius: 0.05,
  },
] as const;

/** Thin grey anatomic landmarks (context only — not impulse pathways).
 *  AV valve rings lie in a shared plane ≈ perpendicular to the long axis (−Y),
 *  so they stay “en face” relative to the heart after anatomic orientation.
 *  Vena-cava junctions are orifice rings; Eustachian is a ridge; fossa is a septal oval.
 */
const ANATOMY_GUIDES: GuideSpec[] = [
  {
    name: "Tricuspid annulus",
    detail: "RA–RV junction · flutter circuit boundary · more apical than mitral",
    radius: 0.007,
    tubularSegments: 72,
    // Shifted toward RV (−X, slight +Z) so triangle-of-Koch / AV node sits septal to the ring
    points: [
      [0.016, 0.01, 0.122],
      [-0.041, 0.02, 0.235],
      [-0.162, 0.023, 0.305],
      [-0.315, 0.017, 0.316],
      [-0.459, 0.003, 0.263],
      [-0.554, -0.014, 0.161],
      [-0.576, -0.03, 0.038],
      [-0.519, -0.04, -0.075],
      [-0.398, -0.043, -0.145],
      [-0.245, -0.037, -0.156],
      [-0.101, -0.023, -0.103],
      [-0.006, -0.006, -0.001],
      [0.016, 0.01, 0.122],
    ],
  },
  {
    kind: "ring",
    name: "IVC–RA junction",
    detail: "Inferior vena cava orifice · inferior RA · CTI lateral border",
    center: IVC_RA_CENTER,
    // Vessel axis inferior, slightly right / anterior toward free wall
    normal: [-0.12, -1, 0.08],
    radius: 0.11,
    tubeRadius: 0.007,
  },
  {
    kind: "ring",
    name: "Coronary sinus ostium",
    detail: "Posteroseptal RA · near triangle of Koch",
    center: CS_OST_CENTER,
    // CS enters from left/posterior
    normal: [0.55, -0.15, -0.82],
    radius: 0.045,
    tubeRadius: 0.006,
  },
  {
    // Posterior CTI border: medial/posterior IVC rim → CS ostium
    name: "Eustachian ridge",
    detail: "IVC to CS · forms CTI posterior border",
    radius: 0.0055,
    tubularSegments: 48,
    points: [
      [-0.32, -0.16, -0.01],
      [-0.24, -0.1, -0.06],
      [-0.15, -0.05, -0.11],
      [-0.09, -0.02, -0.14],
      CS_OST_CENTER,
    ],
  },
  {
    kind: "oval",
    name: "Fossa ovalis (septum)",
    detail: "Interatrial septum · mid RA oval depression",
    center: FOSSA_CENTER,
    normal: [1, 0.04, 0.18],
    majorHint: [0.05, 1, -0.1],
    major: 0.13,
    minor: 0.085,
    tubeRadius: 0.005,
  },
  {
    kind: "ring",
    name: "SVC–RA junction",
    detail: "Superior vena cava orifice · SA node on lateral rim",
    center: SVC_RA_CENTER,
    // Vessel axis superior; SA sits on the lateral (right / −X) rim
    normal: [0.08, 1, -0.12],
    radius: 0.115,
    tubeRadius: 0.007,
  },
  {
    name: "Mitral annulus (guide)",
    detail: "LA–LV junction · slightly more basal/posterior than tricuspid",
    radius: 0.006,
    tubularSegments: 64,
    // Same AV plane as TA; left-sided, slightly basal (+Y) and posterior (−Z)
    points: [
      [0.598, 0.096, 0.004],
      [0.554, 0.105, 0.1],
      [0.452, 0.108, 0.163],
      [0.32, 0.103, 0.178],
      [0.194, 0.092, 0.139],
      [0.106, 0.078, 0.058],
      [0.082, 0.064, -0.044],
      [0.126, 0.055, -0.14],
      [0.228, 0.052, -0.203],
      [0.36, 0.057, -0.218],
      [0.486, 0.068, -0.179],
      [0.574, 0.082, -0.098],
      [0.598, 0.096, 0.004],
    ],
  },
  // Pulmonary vein ostia · posterior LA (common AF trigger sites)
  ...PULMONARY_VEIN_OSTIA.map(
    (pv): GuideRingSpec => ({
      kind: "ring",
      name: pv.label,
      detail: `${pv.label} ostium · posterior LA · common AF trigger`,
      center: [...pv.pos],
      normal: [...pv.normal],
      radius: pv.radius,
      tubeRadius: 0.0055,
    }),
  ),
];

function createGuideMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: 0x7a8a96,
    roughness: 0.55,
    metalness: 0.05,
    emissive: 0x3a4550,
    emissiveIntensity: 0.08,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
  });
}

function tagAnatomyGuide(mesh: THREE.Mesh, name: string, detail: string): THREE.Mesh {
  mesh.name = name;
  mesh.userData.segmentName = name;
  mesh.userData.segmentDetail = detail;
  mesh.userData.segmentId = "guide";
  mesh.userData.isConduction = false;
  mesh.userData.isAnatomyGuide = true;
  mesh.userData.baseEmissive = 0.08;
  return mesh;
}

function createGuideTube(spec: GuideTubeSpec): THREE.Mesh {
  const curve = makeCurve(spec.points);
  const r = spec.radius ?? 0.007;
  const geo = createTaperedTubeGeometry(
    curve,
    spec.tubularSegments ?? 40,
    r,
    r * 0.85,
    6,
  );
  return tagAnatomyGuide(new THREE.Mesh(geo, createGuideMaterial()), spec.name, spec.detail);
}

function createGuideRing(spec: GuideRingSpec): THREE.Mesh {
  const tubeR = spec.tubeRadius ?? 0.007;
  const geo = new THREE.TorusGeometry(spec.radius, tubeR, 8, 48);
  const mesh = new THREE.Mesh(geo, createGuideMaterial());
  mesh.position.set(...spec.center);
  const n = new THREE.Vector3(...spec.normal).normalize();
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
  return tagAnatomyGuide(mesh, spec.name, spec.detail);
}

function createGuideOval(spec: GuideOvalSpec): THREE.Mesh {
  const n = vecUnit(spec.normal);
  let majorDir = vecAdd(spec.majorHint, n, -vecDot(spec.majorHint, n));
  if (vecLen(majorDir) < 0.12) {
    const ref: [number, number, number] = Math.abs(n[1]) < 0.85 ? [0, 1, 0] : [0, 0, 1];
    majorDir = vecCross(n, ref);
  }
  majorDir = vecUnit(majorDir);
  const minorDir = vecUnit(vecCross(n, majorDir));
  const steps = 40;
  const pts: [number, number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const c = Math.cos(a);
    const s = Math.sin(a);
    pts.push([
      spec.center[0] + spec.major * c * majorDir[0] + spec.minor * s * minorDir[0],
      spec.center[1] + spec.major * c * majorDir[1] + spec.minor * s * minorDir[1],
      spec.center[2] + spec.major * c * majorDir[2] + spec.minor * s * minorDir[2],
    ]);
  }
  const curve = new THREE.CatmullRomCurve3(
    pts.map(([x, y, z]) => new THREE.Vector3(x, y, z)),
    true,
    "centripetal",
    0.5,
  );
  const tubeR = spec.tubeRadius ?? 0.005;
  // Closed TubeGeometry so the oval reads as one continuous rim (no seam gap).
  const geo = new THREE.TubeGeometry(curve, 64, tubeR, 6, true);
  return tagAnatomyGuide(new THREE.Mesh(geo, createGuideMaterial()), spec.name, spec.detail);
}

function createGuideMesh(spec: GuideSpec): THREE.Mesh {
  if (spec.kind === "ring") return createGuideRing(spec);
  if (spec.kind === "oval") return createGuideOval(spec);
  return createGuideTube(spec);
}

/**
 * Patient frame: +X left, +Y superior, +Z anterior.
 *
 * Layout inside a ~unit heart sphere (apex left-inferior-anterior):
 * - SA node: SVC–RA junction (right, superior, along sulcus terminalis)
 * - AV node: triangle of Koch (inferior RA septum, near CS)
 * - His: central fibrous body → crest of muscular IV septum
 * - RBB: right septal surface → moderator band → anterior papillary
 * - LBB: left septal cascade → anterior / posterior fascicles
 * - Purkinje: endocardial arborization of both ventricles
 */
const SA: [number, number, number] = [-0.52, 0.58, 0.22];
const AV: [number, number, number] = [0.0, 0.02, -0.12];
/** Compact AV node radius; dual pathways wrap a larger translucent halo in AVNRT. */
const AV_R = 0.048;
const AV_HALO_R = AV_R * 1.55;
/** AVNRT loop radius — sits on the translucent halo surface. */
const AVN_LOOP_R = AV_HALO_R * 1.02;
const HIS_BRANCH: [number, number, number] = [0.05, -0.28, -0.04];
/** Broad LBB cascade on left septal endocardium (under aortic cusp → fascicle split). */
const LBB_ORIGIN: [number, number, number] = [0.18, -0.4, 0.0];
/** Fascicle tips — Purkinje arborizations must start here so tubes visibly join.
 *  Kept inside FIELD_ELLIPSOID with margin for tube radius / Catmull-Rom overshoot. */
/**
 * LAF tip · mid-anterior LV free wall (slightly apical) so fascicle arcs smoothly
 * and Purkinje rays have room — not piled on the Kent basal tip.
 */
const LAF_TIP: [number, number, number] = [0.5, -0.72, 0.24];
/**
 * LPF tip · thicker fascicle · inferior–lateral free-wall hub for the main
 * outward-spreading LV Purkinje arbor.
 */
const LPF_TIP: [number, number, number] = [0.6, -0.84, -0.28];
/**
 * Small left septal fascicle tip — mid-septal cord from the LBB cascade
 * (third fascicle / septal branch of the left system).
 */
const SEPTAL_BRANCH_TIP: [number, number, number] = [0.13, -0.9, 0.05];
/** Raw basal anterolateral landmark — projected onto LV endo shell below. */
const PURK_L_ANT_BASE_RAW: [number, number, number] = [0.52, -0.58, 0.24];

/** Distal tip of RV free-wall Purkinje · superior (right Kent ventricular insertion).
 *  Slightly anterior of the extreme lateral wall so Kent can arc in without a kink. */
const PURK_R_FW_SUP_TIP: [number, number, number] = [-0.64, -0.34, 0.27];
/** Lowest right-septal point that still lies on the septum (further down folds back at the rim). */
const RBB_RIM: [number, number, number] = [-0.12, -0.84, 0.18];
const MOD_BAND_END: [number, number, number] = [-0.48, -0.62, 0.48];

/** Endocardial free-wall shell — Kent tracts hug this (just outside cavity, in the wall). */
const ENDO_SHELL_N2 = FIELD_ELLIPSOID.innerLimit * 1.45;
function endoShell(p: [number, number, number]): [number, number, number] {
  return projectOntoMyocardialShell(p, ENDO_SHELL_N2);
}

/**
 * LV Purkinje / fascicle points on the endocardial free wall.
 * Projects onto the shell but keeps authored lateral (+X) extent so fans spread
 * along the outer endocardium instead of collapsing toward the septum/cavity.
 */
const LV_ENDO_N2 = FIELD_ELLIPSOID.innerLimit * 1.62;
function lvEndo(p: [number, number, number]): [number, number, number] {
  const s = projectOntoMyocardialShell(p, LV_ENDO_N2);
  const x = Math.max(s[0]!, p[0]!);
  if (x === s[0]) return s;
  return projectOntoMyocardialShell([x, s[1]!, s[2]!], LV_ENDO_N2);
}

const _ellA = new THREE.Vector3();
const _ellB = new THREE.Vector3();
const _ellD = new THREE.Vector3();

/** Unit direction in ellipsoid space, and the radius scale √(n²). */
function ellipsoidDirection(p: [number, number, number], out: THREE.Vector3): number {
  const { center, radius } = FIELD_ELLIPSOID;
  out.set((p[0] - center.x) / radius.x, (p[1] - center.y) / radius.y, (p[2] - center.z) / radius.z);
  const len = out.length();
  if (len < 1e-8) {
    out.set(0, -1, 0);
    return 0;
  }
  out.multiplyScalar(1 / len);
  return len;
}

function fromEllipsoidDirection(dir: THREE.Vector3, n2: number): [number, number, number] {
  const { center, radius } = FIELD_ELLIPSOID;
  const s = Math.sqrt(Math.max(1e-6, n2));
  return [center.x + dir.x * s * radius.x, center.y + dir.y * s * radius.y, center.z + dir.z * s * radius.z];
}

/** Shortest-arc blend of two unit directions. */
function slerpUnit(a: THREE.Vector3, b: THREE.Vector3, t: number, out: THREE.Vector3): THREE.Vector3 {
  const dot = THREE.MathUtils.clamp(a.dot(b), -1, 1);
  const theta = Math.acos(dot);
  if (theta < 1e-4) return out.copy(a);
  const s = Math.sin(theta);
  return out
    .copy(a)
    .multiplyScalar(Math.sin((1 - t) * theta) / s)
    .addScaledVector(b, Math.sin(t * theta) / s);
}

/**
 * One smooth arc on the ellipsoid between two points. Depth eases from the
 * start shell to the end shell so the tract stays on the wall instead of
 * chording through the cavity.
 */
function ellipsoidArc(
  from: [number, number, number],
  to: [number, number, number],
  steps: number,
  minN2?: number,
): [number, number, number][] {
  const nA = ellipsoidDirection(from, _ellA);
  const nB = ellipsoidDirection(to, _ellB);
  const n2A = nA * nA;
  const n2B = nB * nB;
  // Hold the free-wall shell only through the middle of the span. The ends stay
  // exactly on the authored points so the next tract meets this one.
  const floor = minN2 != null && !inSeptum(from) && !inSeptum(to) ? minN2 : undefined;
  const out: [number, number, number][] = [];
  const n = Math.max(2, steps);
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    slerpUnit(_ellA, _ellB, u, _ellD);
    let n2 = n2A + (n2B - n2A) * u;
    if (floor != null) {
      const mid = Math.sin(Math.PI * u);
      n2 += (Math.max(n2, floor) - n2) * mid;
    }
    out.push(fromEllipsoidDirection(_ellD, n2));
  }
  out[0] = [from[0], from[1], from[2]];
  out[out.length - 1] = [to[0], to[1], to[2]];
  return out;
}

/** Ellipsoid-normalized coordinates. n² < innerLimit is cavity; the wall is outside that. */
function ellOf(p: [number, number, number]): [number, number, number] {
  const { center, radius } = FIELD_ELLIPSOID;
  return [(p[0] - center.x) / radius.x, (p[1] - center.y) / radius.y, (p[2] - center.z) / radius.z];
}

function n2Of(p: [number, number, number]): number {
  const e = ellOf(p);
  return e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
}

/**
 * A point in the myocardium at this height and longitude.
 * Height is kept, so the tract cannot be flung at the apex by a radial scale.
 */
function onMyocardium(theta: number, ey: number, n2: number): [number, number, number] {
  const { center, radius } = FIELD_ELLIPSOID;
  const eyClamped = THREE.MathUtils.clamp(ey, -Math.sqrt(n2) * 0.96, Math.sqrt(n2) * 0.96);
  const h = Math.sqrt(Math.max(1e-4, n2 - eyClamped * eyClamped));
  return [
    center.x + h * Math.cos(theta) * radius.x,
    center.y + eyClamped * radius.y,
    center.z + h * Math.sin(theta) * radius.z,
  ];
}

function wrapAngle(d: number): number {
  if (d > Math.PI) return d - Math.PI * 2;
  if (d < -Math.PI) return d + Math.PI * 2;
  return d;
}

/**
 * Arc on the myocardial shell between two wall points. Constant depth, so the
 * tract follows the ellipsoid instead of cutting the cavity. A small bow toward
 * the free wall opens Purkinje into petals.
 */
function shellLerp(
  from: [number, number, number],
  to: [number, number, number],
  shellN2: number,
  steps: number,
  petal: number,
): [number, number, number][] {
  const a = ellOf(from);
  const b = ellOf(to);
  const thA = Math.atan2(a[2], a[0]);
  const thB = Math.atan2(b[2], b[0]);
  const dth = wrapAngle(thB - thA);
  const prefer = b[0] >= 0 ? 0 : Math.PI;
  const bowSign = Math.sign(wrapAngle(prefer - (thA + dth * 0.5))) || (b[0] >= 0 ? 1 : -1);
  // The bow has to stay gentler than the trip to the tip, or the petal hooks back.
  const bow = Math.min(petal, Math.abs(dth) * 0.28 + Math.abs(b[1] - a[1]) * 0.12);
  const out: [number, number, number][] = [];
  const n = Math.max(16, steps);
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    const s = petal > 0 ? Math.pow(u, 0.65) : u * u * (3 - 2 * u);
    const th = thA + dth * s + bowSign * Math.sin(Math.PI * s) * bow;
    const ey = a[1] + (b[1] - a[1]) * s;
    out.push(onMyocardium(th, ey, shellN2));
  }
  out[0] = [from[0], from[1], from[2]];
  out[out.length - 1] = [to[0], to[1], to[2]];
  return dedupePoints(out, 0.004);
}

/**
 * Short step off the septal sheet onto the myocardial shell at the same height.
 * Scaling the whole ray out of the center is what threw the fascicles at the apex.
 */
function peelOntoWall(
  from: [number, number, number],
  face: -1 | 1,
  shellN2: number,
): { exit: [number, number, number]; shellStart: [number, number, number] } {
  let exit = from;
  let bestN = n2Of(from);
  for (let i = 1; i <= 8; i++) {
    const q = onSeptum(
      [from[0] + face * 0.055 * i, from[1] - 0.018 * i, from[2] + face * 0.012 * i],
      face,
    );
    const n = n2Of(q);
    if (i > 2 && n + 0.02 < bestN) break;
    exit = q;
    if (n > bestN) bestN = n;
    if (n >= FIELD_ELLIPSOID.innerLimit * 0.9) break;
  }
  const e = ellOf(exit);
  const shellStart = onMyocardium(Math.atan2(e[2], e[0]), e[1], shellN2);
  return { exit, shellStart };
}

/** Fascicle: a short septal stem, then one arc along the LV wall to the tip. */
function shellArc(
  from: [number, number, number],
  to: [number, number, number],
  shellN2: number,
  steps = 36,
): [number, number, number][] {
  const { exit, shellStart } = peelOntoWall(from, 1, shellN2);
  const stem = septalFaceArc(from, exit, 1, 8);
  const lift = densifyLinear([exit, shellStart]);
  const wall = shellLerp(shellStart, to, shellN2, steps, 0);
  return dedupePoints([...stem, ...lift.slice(1), ...wall.slice(1)], 0.004);
}

/** Purkinje petal on the wall. A deep start peels off the septum first. */
function ellipsoidBow(
  from: [number, number, number],
  to: [number, number, number],
  shellN2: number,
  steps = 40,
  face: -1 | 1 = 1,
): [number, number, number][] {
  if (n2Of(from) >= shellN2 * 0.82) return shellLerp(from, to, shellN2, steps, 0.3);
  const { exit, shellStart } = peelOntoWall(from, face, shellN2);
  const stem = septalFaceArc(from, exit, face, 8);
  const lift = densifyLinear([exit, shellStart]);
  const petal = shellLerp(shellStart, to, shellN2, steps, 0.3);
  return dedupePoints([...stem, ...lift.slice(1), ...petal.slice(1)], 0.004);
}

function septalFacePoint(
  from: [number, number, number],
  to: [number, number, number],
  face: -1 | 1,
  u: number,
): [number, number, number] {
  if (u <= 0) return [from[0], from[1], from[2]];
  if (u >= 1) return [to[0], to[1], to[2]];
  return onSeptum(
    [
      from[0] + (to[0] - from[0]) * u,
      from[1] + (to[1] - from[1]) * u,
      from[2] + (to[2] - from[2]) * u,
    ],
    face,
  );
}

/** One curve on a septal face. Cartesian control points past the rim fold backward. */
function septalFaceArc(
  from: [number, number, number],
  to: [number, number, number],
  face: -1 | 1,
  steps = 28,
): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let i = 0; i <= steps; i++) out.push(septalFacePoint(from, to, face, i / steps));
  return dedupePoints(out);
}

function dedupePoints(pts: [number, number, number][], minStep = 0.006): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (const p of pts) {
    const prev = out[out.length - 1];
    if (prev && Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) < minStep) continue;
    out.push(p);
  }
  return out.length >= 2 ? out : pts;
}

/** Even samples along each straight span — septal bundles stay on the plane they were built on. */
function densifyLinear(points: [number, number, number][]): [number, number, number][] {
  if (points.length < 2) return points;
  const out: [number, number, number][] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const steps = Math.max(2, Math.min(16, Math.round(dist / 0.06)));
    for (let s = i === 0 ? 0 : 1; s <= steps; s++) {
      const u = s / steps;
      out.push([a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u]);
    }
  }
  return dedupePoints(out);
}

/** Chain control points into one continuous ellipsoid arc. */
function geodesicChain(
  points: [number, number, number][],
  minN2?: number,
): [number, number, number][] {
  if (points.length < 2) return points;
  const out: [number, number, number][] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const steps = Math.max(3, Math.min(24, Math.round(dist / 0.05)));
    const span = ellipsoidArc(a, b, steps, minN2);
    for (let j = i === 0 ? 0 : 1; j < span.length; j++) out.push(span[j]!);
  }
  return dedupePoints(out);
}

class PolylineCurve3 extends THREE.Curve<THREE.Vector3> {
  readonly points: THREE.Vector3[];
  constructor(pts: [number, number, number][]) {
    super();
    this.points = pts.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
    this.arcLengthDivisions = Math.max(48, this.points.length * 2);
  }
  getPoint(t: number, optionalTarget?: THREE.Vector3): THREE.Vector3 {
    const target = optionalTarget ?? new THREE.Vector3();
    const pts = this.points;
    const n = Math.max(1, pts.length - 1);
    const x = THREE.MathUtils.clamp(t, 0, 1) * n;
    const i = Math.min(n - 1, Math.floor(x));
    const next = pts[i + 1] ?? pts[i]!;
    return target.copy(pts[i]!).lerp(next, x - i);
  }
}

/**
 * Climb on the shell by angle and height. A straight lerp cuts across the cavity
 * and into the other ventricle.
 */
function shellClimb(
  project: (p: [number, number, number]) => [number, number, number],
  from: [number, number, number],
  to: [number, number, number],
  pinEnd = false,
): [number, number, number][] {
  const end = pinEnd ? to : project(to);
  // Septal twigs stay in the slab. A radial arc would lift them off the septum.
  if (project === asIs) return densifyLinear([from, end]);
  return dedupePoints(ellipsoidArc(from, end, 20, LV_ENDO_N2));
}

const asIs = (p: [number, number, number]): [number, number, number] => p;

/** Sit a descending bundle on the septal endocardium (left face +1, right face −1). */
function onSeptum(p: [number, number, number], face: -1 | 1): [number, number, number] {
  return projectOntoSeptum(p, face);
}

/** RV free-wall endocardium — keeps the point on the patient's right. */
function rvEndo(p: [number, number, number]): [number, number, number] {
  const s = projectOntoMyocardialShell(p, LV_ENDO_N2);
  const x = Math.min(s[0]!, p[0]!);
  if (x === s[0]) return s;
  return projectOntoMyocardialShell([x, s[1]!, s[2]!], LV_ENDO_N2);
}

/** Distal tip of LV anterolateral Purkinje · base (left Kent ventricular insertion).
 *  On the free-wall endocardial shell — never a chord through the cavity. */
const PURK_L_ANT_BASE_TIP: [number, number, number] = lvEndo(PURK_L_ANT_BASE_RAW);

/**
 * Left Kent along the mitral AV groove / annulus.
 * Project to the endocardial shell, then force Y down to valve-plane height so the
 * tract cannot ride the superior LA wall toward Bachmann (y ≈ 0.4–0.7).
 */
function mitralGroove(p: [number, number, number]): [number, number, number] {
  const s = endoShell(p);
  // Fibrous plane ~0.04; mitral hinge / AV groove sits at or just below it
  const y = Math.min(-0.02, Math.max(-0.16, p[1]!));
  // Keep lateral X out on the free wall (shell can pull inward)
  const x = Math.max(s[0]!, p[0]! * 0.92);
  return [x, y, s[2]!];
}

/**
 * Right Kent along the tricuspid AV groove / annulus.
 * Same idea as mitralGroove: endocardial shell at hinge height, skirting the
 * orifice on the free-wall side.
 */
function tricuspidGroove(p: [number, number, number]): [number, number, number] {
  const s = endoShell(p);
  // Tricuspid hinge sits slightly more apical than mitral
  const y = Math.min(-0.01, Math.max(-0.14, p[1]!));
  // Keep lateral (−X) out on the RV free wall
  const x = Math.min(s[0]!, p[0]! * 0.92);
  return [x, y, s[2]!];
}

/** Approximate center of the authored tricuspid annulus guide ring (XZ). */
const TRICUSPID_RING_C: [number, number] = [-0.22, 0.08];

/**
 * Push a tricuspid-annulus landmark radially outward so Kent stays on the
 * free-wall / AV-groove side of the orifice (never chords across the valve).
 */
function outsideTricuspid(p: [number, number, number], scale = 1.16): [number, number, number] {
  const [cx, cz] = TRICUSPID_RING_C;
  const dx = p[0]! - cx;
  const dz = p[2]! - cz;
  return tricuspidGroove([cx + dx * scale, p[1]!, cz + dz * scale]);
}

function v3(p: [number, number, number]): THREE.Vector3 {
  return new THREE.Vector3(p[0], p[1], p[2]);
}

/**
 * C¹ cubic Bezier chain through waypoints (Catmull–Rom → Bezier).
 * Use when the tract must follow a polyline (e.g. wrap outside an annulus).
 */
function makeSmoothCurveThrough(points: [number, number, number][]): THREE.CurvePath<THREE.Vector3> {
  const path = new THREE.CurvePath<THREE.Vector3>();
  const pts = points.map(v3);
  if (pts.length < 2) return path;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    const prev =
      pts[i - 1] ??
      p0.clone().sub(p1.clone().sub(p0));
    const next =
      pts[i + 2] ??
      p1.clone().add(p1.clone().sub(p0));
    // Standard centripetal-ish local cubic: B1 = P0+(P1−P₋₁)/6, B2 = P1−(P₂−P0)/6
    const b1 = p0.clone().add(p1.clone().sub(prev).multiplyScalar(1 / 6));
    const b2 = p1.clone().sub(next.clone().sub(p0).multiplyScalar(1 / 6));
    path.add(new THREE.CubicBezierCurve3(p0, b1, b2, p1));
  }
  return path;
}

/**
 * Two C¹-joined cubic Beziers — smooth AV → annulus → free-wall tip (left Kent).
 */
function makeKentBezierCurve(
  midAnnulus: [number, number, number],
  tip: [number, number, number],
  exitCtrl: [number, number, number],
  annulusCtrl: [number, number, number],
  wallCtrl: [number, number, number],
): THREE.CurvePath<THREE.Vector3> {
  const av = v3(AV);
  const mid = v3(midAnnulus);
  const end = v3(tip);
  const c1 = v3(exitCtrl);
  const c2 = v3(annulusCtrl);
  // Match first-curve end tangent so the join has no corner
  const joinTan = mid.clone().sub(c2);
  const c3 = mid.clone().addScaledVector(joinTan, 0.9);
  const c4 = v3(wallCtrl);
  const path = new THREE.CurvePath<THREE.Vector3>();
  path.add(new THREE.CubicBezierCurve3(av, c1, c2, mid));
  path.add(new THREE.CubicBezierCurve3(mid, c3, c4, end));
  return path;
}

/** Left-lateral Kent · mitral groove → LV anterolateral Purkinje tip. */
const ACC_L_LA: [number, number, number] = mitralGroove([0.5, -0.05, 0.1]);
function buildLeftKentCurve(): THREE.CurvePath<THREE.Vector3> {
  return makeKentBezierCurve(
    ACC_L_LA,
    PURK_L_ANT_BASE_TIP,
    mitralGroove([0.16, -0.02, -0.06]),
    mitralGroove([0.34, -0.03, 0.02]),
    endoShell([0.52, -0.38, 0.18]),
  );
}

/**
 * Right-lateral Kent · wrap OUTSIDE the posterior–lateral tricuspid rim to AV
 * (not the anterior free-wall arc), then down to the Purkinje tip.
 * Waypoints track the authored tricuspid annulus guide, radially inflated.
 */
const ACC_R_LA: [number, number, number] = outsideTricuspid([-0.554, -0.014, 0.161], 1.16);
function buildRightKentCurve(): THREE.CurvePath<THREE.Vector3> {
  return makeSmoothCurveThrough([
    AV,
    // Leave Koch along the posterior / inferoseptal rim (outside the orifice)
    outsideTricuspid([-0.006, -0.006, -0.001], 1.08),
    outsideTricuspid([-0.101, -0.023, -0.103], 1.12),
    outsideTricuspid([-0.245, -0.037, -0.156], 1.15),
    // Sweep the posterior free-wall annulus toward the lateral groove
    outsideTricuspid([-0.398, -0.043, -0.145], 1.16),
    outsideTricuspid([-0.519, -0.04, -0.075], 1.17),
    outsideTricuspid([-0.576, -0.03, 0.038], 1.16),
    ACC_R_LA,
    // Lateral groove → endocardial descent to tip
    endoShell([-0.6, -0.12, 0.2]),
    endoShell([-0.62, -0.22, 0.24]),
    PURK_R_FW_SUP_TIP,
  ]);
}

/** CTI flutter ring landmarks (RA around tricuspid annulus) */
const CTI_LAT: [number, number, number] = [-0.48, -0.02, 0.18];
const CTI_MED: [number, number, number] = [-0.06, 0.0, -0.14];
const SEPT_SUP: [number, number, number] = [0.06, 0.42, -0.16];
const ROOF_LAT: [number, number, number] = [-0.42, 0.62, 0.2];

/** Must stay in sync with applyAnatomicOrientation when pose changes. */
const ANATOMIC_EULER_DEG = { z: 22, x: -38, y: 8 } as const;

function degToRad(d: number): number {
  return (d * Math.PI) / 180;
}

/** Inverse of Three.js ZYX euler (Rz·Ry·Rx) — map world → heart-local. */
function worldToLocalAnatomic(v: [number, number, number]): [number, number, number] {
  const z = degToRad(-ANATOMIC_EULER_DEG.z);
  const y = degToRad(-ANATOMIC_EULER_DEG.y);
  const x = degToRad(-ANATOMIC_EULER_DEG.x);
  const cz = Math.cos(z);
  const sz = Math.sin(z);
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  const cx = Math.cos(x);
  const sx = Math.sin(x);
  let x1 = v[0] * cz - v[1] * sz;
  let y1 = v[0] * sz + v[1] * cz;
  let z1 = v[2];
  const x2 = x1 * cy + z1 * sy;
  const y2 = y1;
  const z2 = -x1 * sy + z1 * cy;
  return [x2, y2 * cx - z2 * sx, y2 * sx + z2 * cx];
}

function vecSub(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vecAdd(a: [number, number, number], b: [number, number, number], s = 1): [number, number, number] {
  return [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2]];
}

function vecDot(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function vecLen(v: [number, number, number]): number {
  return Math.hypot(v[0], v[1], v[2]) || 1;
}

function vecUnit(v: [number, number, number]): [number, number, number] {
  const m = vecLen(v);
  return [v[0] / m, v[1] / m, v[2] / m];
}

function vecCross(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** Straight AV → bifurcation axis (His must stay collinear — no off-axis control points). */
const HIS_DIR = vecUnit(vecSub(HIS_BRANCH, AV));
/** Loop / penetrating-His junction on the AV halo, on the His axis. */
const HIS_PEN: [number, number, number] = vecAdd(AV, HIS_DIR, AVN_LOOP_R);

/**
 * Dual-pathway loop on the AV halo. Diameter is fixed on the His axis (HIS_PEN unchanged);
 * the wrap direction is tipped partly toward the AP camera so the ring faces the user a bit more.
 */
function avnrtLimbPoints(side: number, steps: number): [number, number, number][] {
  const C: [number, number, number] = [AV[0], AV[1], AV[2]];
  const R = AVN_LOOP_R;
  const U = HIS_DIR;

  // Edge-on / His-plane wrap (previous look)
  let ref: [number, number, number] = [0, 0, 1];
  if (Math.abs(vecDot(U, ref)) > 0.85) ref = [1, 0, 0];
  const NEdge = vecUnit(vecCross(U, ref));
  const VEdge = vecUnit(vecCross(NEdge, U));

  // Most face-on plane that still contains His (normal = camera ⊥ His)
  const cam = vecUnit(worldToLocalAnatomic([0, 0, 1]));
  let NFace = vecAdd(cam, U, -vecDot(cam, U));
  if (vecLen(NFace) < 0.15) NFace = NEdge;
  else NFace = vecUnit(NFace);
  const VFace = vecUnit(vecCross(NFace, U));

  // Blend toward the user without leaving the His diameter / halo
  const faceBlend = 0.42;
  const VMixed: [number, number, number] = [
    VEdge[0] + (VFace[0] - VEdge[0]) * faceBlend,
    VEdge[1] + (VFace[1] - VEdge[1]) * faceBlend,
    VEdge[2] + (VFace[2] - VEdge[2]) * faceBlend,
  ];
  const V = vecUnit(vecAdd(VMixed, U, -vecDot(VMixed, U)));

  const pts: [number, number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const a = Math.PI + (i / steps) * Math.PI; // atrial (π) → His (2π)
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    pts.push([
      C[0] + R * (cos * U[0] + side * sin * V[0]),
      C[1] + R * (cos * U[1] + side * sin * V[1]),
      C[2] + R * (cos * U[2] + side * sin * V[2]),
    ]);
  }
  pts[0] = vecAdd(C, U, -R);
  pts[pts.length - 1] = [HIS_PEN[0], HIS_PEN[1], HIS_PEN[2]];
  return pts;
}

const AVNRT_SLOW_POINTS = avnrtLimbPoints(-1, 18);
const AVNRT_FAST_POINTS = avnrtLimbPoints(1, 18);

const PATHS: PathSpec[] = [
  // —— Internodal / atrial ——
  {
    id: "internodal",
    name: "Anterior internodal tract",
    detail: "SA → anterior RA → septum → AV",
    radiusStart: 0.014,
    radiusEnd: 0.008,
    tubularSegments: 56,
    points: [
      SA,
      [-0.38, 0.52, 0.32],
      [-0.18, 0.42, 0.22],
      [-0.02, 0.28, 0.05],
      [0.02, 0.14, -0.06],
      AV,
    ],
  },
  {
    id: "internodal",
    name: "Bachmann bundle",
    detail: "Interatrial conduction · superior LA",
    radiusStart: 0.013,
    radiusEnd: 0.007,
    tubularSegments: 64,
    taperEase: "smootherstep",
    points: [
      SA,
      [-0.28, 0.68, 0.08],
      [-0.05, 0.74, -0.05],
      [0.22, 0.7, -0.15],
      [0.45, 0.58, -0.22],
      [0.55, 0.42, -0.18],
    ],
  },
  {
    id: "internodal",
    name: "Middle internodal tract",
    detail: "Wenckebach · through atrial septum",
    radiusStart: 0.011,
    radiusEnd: 0.007,
    points: [
      SA,
      [-0.3, 0.45, 0.05],
      [-0.12, 0.28, -0.08],
      AV,
    ],
  },
  {
    id: "internodal",
    name: "Posterior internodal (Thorel)",
    detail: "Crista terminalis → CS ostium → AV",
    radiusStart: 0.012,
    radiusEnd: 0.007,
    tubularSegments: 56,
    points: [
      SA,
      [-0.58, 0.4, 0.18],
      [-0.55, 0.22, 0.12],
      [-0.4, 0.1, -0.02],
      [-0.18, 0.04, -0.18],
      [-0.06, 0.02, -0.16],
      AV,
    ],
  },
  {
    id: "internodal",
    name: "SA node extension (sulcus)",
    detail: "Crescent along sulcus terminalis",
    radiusStart: 0.014,
    radiusEnd: 0.008,
    points: [
      [-0.48, 0.68, 0.18],
      SA,
      [-0.55, 0.48, 0.28],
      [-0.58, 0.35, 0.22],
    ],
  },

  // —— CTI-dependent flutter macro-reentry (CCW order: CTI → septum → roof → crista) ——
  {
    id: "flutter",
    name: "Cavotricuspid isthmus",
    detail: "IVC–tricuspid corridor · typical flutter slow zone",
    radiusStart: 0.008,
    radiusEnd: 0.007,
    tubularSegments: 40,
    points: [
      CTI_LAT,
      [-0.38, -0.04, 0.1],
      [-0.22, -0.02, -0.02],
      CTI_MED,
    ],
  },
  {
    id: "flutter",
    name: "Septal ascending limb",
    detail: "CS / Koch → superior RA septum",
    radiusStart: 0.008,
    radiusEnd: 0.007,
    tubularSegments: 48,
    points: [
      CTI_MED,
      [-0.02, 0.12, -0.14],
      [0.02, 0.28, -0.16],
      SEPT_SUP,
    ],
  },
  {
    id: "flutter",
    name: "RA roof",
    detail: "Superior RA · toward SVC / sulcus",
    radiusStart: 0.008,
    radiusEnd: 0.007,
    tubularSegments: 48,
    points: [
      SEPT_SUP,
      [-0.12, 0.55, -0.05],
      [-0.28, 0.62, 0.08],
      ROOF_LAT,
    ],
  },
  {
    id: "flutter",
    name: "Crista terminalis (descending)",
    detail: "Lateral RA · crista toward IVC / CTI",
    radiusStart: 0.008,
    radiusEnd: 0.007,
    tubularSegments: 56,
    points: [
      ROOF_LAT,
      [-0.52, 0.4, 0.24],
      [-0.55, 0.2, 0.22],
      [-0.52, 0.08, 0.2],
      CTI_LAT,
    ],
  },

  // —— Dual AV-nodal pathways · full reentrant loop on the AV halo ——
  // Slow (posteroinferior) + fast (anterosuperior) share atrial & His poles.
  {
    id: "avnrtSlow",
    name: "Slow pathway (AVN loop)",
    detail: "Posteroinferior half-loop · typical anterograde / atypical retrograde limb",
    radiusStart: 0.0075,
    radiusEnd: 0.0055,
    tubularSegments: 64,
    points: AVNRT_SLOW_POINTS,
  },
  {
    id: "avnrtFast",
    name: "Fast pathway (AVN loop)",
    detail: "Anterosuperior half-loop · typical retrograde / atypical anterograde limb",
    radiusStart: 0.007,
    radiusEnd: 0.0055,
    tubularSegments: 64,
    points: AVNRT_FAST_POINTS,
  },

  // —— His (collinear AV → HIS_PEN → HIS_BRANCH — no off-axis mids) ——
  {
    id: "his",
    name: "Penetrating His bundle",
    detail: "Compact AVN → halo exit · meets dual-pathway split",
    radiusStart: 0.015,
    radiusEnd: 0.014,
    tubularSegments: 24,
    points: [AV, HIS_PEN],
  },
  {
    id: "his",
    name: "Branching His bundle",
    detail: "From dual-pathway / penetrating junction → bifurcation",
    radiusStart: 0.014,
    radiusEnd: 0.013,
    tubularSegments: 32,
    points: [HIS_PEN, HIS_BRANCH],
  },

  // —— Right bundle (slender, discrete, singular) ——
  // RV is patient's right (−X) and more anterior (+Z) than LV
  {
    id: "rbb",
    name: "Right bundle branch",
    detail: "Slender cord on right septal subendocardium",
    radiusStart: 0.012,
    radiusEnd: 0.006,
    tubularSegments: 72,
    points: [HIS_BRANCH, onSeptum(RBB_RIM, -1)],
  },
  {
    id: "rbb",
    name: "Moderator band",
    detail: "Septomarginal trabecula → ant. papillary",
    radiusStart: 0.008,
    radiusEnd: 0.005,
    tubularSegments: 40,
    points: [
      onSeptum(RBB_RIM, -1),
      [-0.2, -1.0, 0.34],
      [-0.3, -0.9, 0.42],
      [-0.4, -0.76, 0.5],
      [-0.45, -0.66, 0.5],
      MOD_BAND_END,
    ],
  },

  // —— Left bundle / fascicles ——
  // Short cascade → thinner LAF (anterosuperior free-wall wrap) → thicker LPF
  // (inferior–lateral free wall) → small mid-septal fascicle.
  {
    id: "lbb",
    name: "Left bundle (cascade)",
    detail: "Broad left septal fan under aortic cusp → fascicle split",
    radiusStart: 0.02,
    radiusEnd: 0.018,
    tubularSegments: 40,
    taperEase: "smootherstep",
    points: [
      HIS_BRANCH,
      onSeptum([0.1, -0.32, -0.03], 1),
      onSeptum([0.14, -0.36, -0.02], 1),
      onSeptum(LBB_ORIGIN, 1),
    ],
  },
  {
    id: "lbb",
    name: "Left septal fascicle",
    detail: "Small mid-septal branch of the LBB cascade",
    radiusStart: 0.012,
    radiusEnd: 0.0045,
    tubularSegments: 40,
    points: [onSeptum(LBB_ORIGIN, 1), [0.15, -0.62, 0.02], SEPTAL_BRANCH_TIP],
  },
  {
    id: "lbba",
    name: "Left anterior fascicle",
    detail: "Thinner fascicle · smooth arc to mid-anterior LV endocardium",
    radiusStart: 0.016,
    radiusEnd: 0.01,
    tubularSegments: 72,
    taperEase: "smootherstep",
    points: [onSeptum(LBB_ORIGIN, 1), lvEndo(LAF_TIP)],
  },
  {
    id: "lbbp",
    name: "Left posterior fascicle",
    detail: "Thicker fascicle · inferior–lateral LV free wall · main arbor hub",
    radiusStart: 0.018,
    radiusEnd: 0.012,
    tubularSegments: 72,
    taperEase: "smootherstep",
    points: [onSeptum(LBB_ORIGIN, 1), lvEndo(LPF_TIP)],
  },

  // —— RV Purkinje (few fine twigs — not a mirror of LV) ——
  {
    id: "purkinjeR",
    name: "RV free wall Purkinje · superior",
    detail: "From anterior papillary region",
    radiusStart: 0.007,
    radiusEnd: 0.0035,
    tubularSegments: 40,
    taperEase: "smootherstep",
    points: shellClimb(rvEndo, MOD_BAND_END, PURK_R_FW_SUP_TIP, true),
  },
  {
    id: "purkinjeR",
    name: "RV free wall Purkinje · mid",
    detail: "Lateral RV endocardium",
    radiusStart: 0.0065,
    radiusEnd: 0.003,
    taperEase: "smootherstep",
    points: shellClimb(rvEndo, MOD_BAND_END, [-0.78, -0.16, 0.12]),
  },
  {
    id: "purkinjeR",
    name: "RV free wall Purkinje · inferior",
    detail: "Inferior RV",
    radiusStart: 0.006,
    radiusEnd: 0.003,
    taperEase: "smootherstep",
    points: shellClimb(rvEndo, onSeptum(RBB_RIM, -1), [-0.58, -0.2, -0.02]),
  },
  {
    id: "purkinjeR",
    name: "RV apical Purkinje",
    detail: "RV apex network",
    radiusStart: 0.006,
    radiusEnd: 0.003,
    taperEase: "smootherstep",
    points: shellClimb(rvEndo, onSeptum(RBB_RIM, -1), [-0.22, -0.18, 0.68]),
  },
  {
    id: "purkinjeR",
    name: "RV septal Purkinje",
    detail: "Sparse right septal twigs",
    radiusStart: 0.006,
    radiusEnd: 0.003,
    taperEase: "smootherstep",
    points: shellClimb(
      asIs,
      septalFacePoint(HIS_BRANCH, onSeptum(RBB_RIM, -1), -1, 0.5),
      [-0.04, -0.22, 0.1],
    ),
  },

  // —— LV Purkinje ——
  // Curve order is load-bearing for fascicular-block gating:
  //   0–2 LAF · 3–6 LPF (outward free-wall fan) · 7 septal fascicle
  // Rays stay on the endocardial wall and spread OUTWARD (not into the cavity).
  {
    id: "purkinjeL",
    name: "LV anterior Purkinje · apex",
    detail: "From LAF tip · turns at the apex and climbs the anterior wall",
    radiusStart: 0.008,
    radiusEnd: 0.003,
    tubularSegments: 56,
    taperEase: "smootherstep",
    points: shellClimb(lvEndo, lvEndo(LAF_TIP), [0.42, -0.18, 0.48]),
  },
  {
    id: "purkinjeL",
    name: "LV anterior Purkinje · lateral",
    detail: "From LAF tip · outward along mid-anterior free wall",
    radiusStart: 0.008,
    radiusEnd: 0.003,
    tubularSegments: 48,
    taperEase: "smootherstep",
    points: shellClimb(lvEndo, lvEndo(LAF_TIP), [0.92, -0.28, 0.05]),
  },
  {
    id: "purkinjeL",
    name: "LV anterolateral Purkinje · base",
    detail: "From LAF tip · basal anterolateral LV (Kent insertion)",
    radiusStart: 0.009,
    radiusEnd: 0.0035,
    tubularSegments: 56,
    taperEase: "smootherstep",
    // Follow the free-wall shell basally — never chord through the cavity
    points: shellClimb(lvEndo, lvEndo(LAF_TIP), PURK_L_ANT_BASE_TIP, true),
  },
  // LPF: umbrella OUT along the free-wall endocardium (lateral / post / apical)
  {
    id: "purkinjeL",
    name: "LV inferior Purkinje · apex",
    detail: "From LPF tip · turns under the apex and climbs the inferior wall",
    radiusStart: 0.011,
    radiusEnd: 0.004,
    tubularSegments: 56,
    taperEase: "smootherstep",
    points: shellClimb(lvEndo, lvEndo(LPF_TIP), [0.58, -0.22, -0.46]),
  },
  {
    id: "purkinjeL",
    name: "LV lateral Purkinje · mid wall",
    detail: "From LPF tip · outward along mid-lateral free wall",
    radiusStart: 0.011,
    radiusEnd: 0.004,
    tubularSegments: 56,
    taperEase: "smootherstep",
    points: shellClimb(lvEndo, lvEndo(LPF_TIP), [0.88, -0.36, -0.18]),
  },
  {
    id: "purkinjeL",
    name: "LV posterolateral Purkinje",
    detail: "From LPF tip · posterolateral free wall (outward)",
    radiusStart: 0.01,
    radiusEnd: 0.004,
    tubularSegments: 56,
    taperEase: "smootherstep",
    points: shellClimb(lvEndo, lvEndo(LPF_TIP), [0.62, -0.26, -0.52]),
  },
  {
    id: "purkinjeL",
    name: "LV posterior Purkinje · base",
    detail: "From LPF tip · basal posterior free wall",
    radiusStart: 0.01,
    radiusEnd: 0.0035,
    tubularSegments: 56,
    taperEase: "smootherstep",
    points: shellClimb(lvEndo, lvEndo(LPF_TIP), [0.36, -0.14, -0.36]),
  },
  // One short apical twig from the septal fascicle (no back-up “mid” limb)
  {
    id: "purkinjeL",
    name: "LV septal Purkinje",
    detail: "From septal fascicle · rounds the apex and turns back up the septum",
    radiusStart: 0.006,
    radiusEnd: 0.0025,
    tubularSegments: 40,
    taperEase: "smootherstep",
    points: shellClimb(asIs, SEPTAL_BRANCH_TIP, [0.1, -0.28, 0.04]),
  },

  // —— Accessory pathways (WPW / AVRT) · left & right Kent ——
  // Exact cubic Bezier CurvePaths (buildCurve) — Catmull-Rom through control
  // points was causing tip bumps and AV elbows.
  {
    id: "accessory",
    name: "Kent bundle (left lateral)",
    detail: "AVRT limb · AV ↔ mitral annulus / AV groove ↔ LV anterolateral Purkinje tip",
    radiusStart: 0.015,
    radiusEnd: 0.004,
    tubularSegments: 128,
    points: [AV, ACC_L_LA, PURK_L_ANT_BASE_TIP],
    buildCurve: buildLeftKentCurve,
  },
  {
    id: "accessoryR",
    name: "Kent bundle (right lateral)",
    detail: "AVRT limb · AV ↔ tricuspid annulus / AV groove ↔ RV free-wall Purkinje tip",
    radiusStart: 0.015,
    radiusEnd: 0.004,
    tubularSegments: 128,
    points: [AV, ACC_R_LA, PURK_R_FW_SUP_TIP],
    buildCurve: buildRightKentCurve,
  },
];

const PATH_DETAIL = new Map(PATHS.map((p) => [p.name, p.detail]));

function startLandmark(branch: { points: Array<{ landmark: string } | { bend: Vec3 }> }): string | undefined {
  const first = branch.points[0];
  return first && "landmark" in first ? first.landmark : undefined;
}

function endLandmark(branch: { points: Array<{ landmark: string } | { bend: Vec3 }> }): string | undefined {
  const last = branch.points[branch.points.length - 1];
  return last && "landmark" in last ? last.landmark : undefined;
}

function classifyLvPurkinjeFan(name: string, start?: string): PurkinjeFan {
  const n = name.toLowerCase();
  if (n.includes("septal")) return "septal";
  if (
    start === "lafTip" ||
    start === "lvAntLow" ||
    start === "lvAntFork" ||
    start === "lvAntBaseFork" ||
    start === "lvLatFork" ||
    (start != null && start.startsWith("ant"))
  ) {
    return "laf";
  }
  if (
    start === "lpfTip" ||
    start === "lpfBottom" ||
    start === "lvPostBase" ||
    (start != null && (start.startsWith("inf") || start.startsWith("post")))
  ) {
    return "lpf";
  }
  if (n.includes("inferior") || n.includes("posterior")) return "lpf";
  if (n.includes("anterior") || n.includes("anterolateral") || n.includes("lateral")) return "laf";
  return "lpf";
}

function avnrtSpecsAt(av: Vec3, hisPen: Vec3): PathSpec[] {
  const U = vecUnit(vecSub(hisPen, av));
  const dist = vecLen(vecSub(hisPen, av));
  const R = Math.min(AVN_LOOP_R, Math.max(0.03, dist * 0.92));
  const limb = (side: number): Vec3[] => {
    let ref: Vec3 = [0, 0, 1];
    if (Math.abs(vecDot(U, ref)) > 0.85) ref = [1, 0, 0];
    const N = vecUnit(vecCross(U, ref));
    const V = vecUnit(vecCross(N, U));
    const pts: Vec3[] = [];
    const steps = 18;
    for (let i = 0; i <= steps; i++) {
      const a = Math.PI + (i / steps) * Math.PI;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      pts.push([
        av[0] + R * (cos * U[0] + side * sin * V[0]),
        av[1] + R * (cos * U[1] + side * sin * V[1]),
        av[2] + R * (cos * U[2] + side * sin * V[2]),
      ]);
    }
    pts[0] = vecAdd(av, U, -R);
    pts[pts.length - 1] = [hisPen[0], hisPen[1], hisPen[2]];
    return pts;
  };
  return [
    {
      id: "avnrtSlow",
      name: "Slow pathway (AVN loop)",
      detail: "Posteroinferior half-loop · typical anterograde / atypical retrograde limb",
      radiusStart: 0.0075,
      radiusEnd: 0.0055,
      tubularSegments: 64,
      // V leans anterosuperior, so the −V side is the posteroinferior (CS-ostium) limb.
      points: limb(1),
    },
    {
      id: "avnrtFast",
      name: "Fast pathway (AVN loop)",
      detail: "Anterosuperior half-loop · typical retrograde / atypical anterograde limb",
      radiusStart: 0.007,
      radiusEnd: 0.0055,
      tubularSegments: 64,
      points: limb(-1),
    },
  ];
}

function branchPts(authored: ConductionLayout, branch: BranchLayout): Pt[] {
  return resolveBranchPoints(authored, branch).map((p) => [p[0], p[1], p[2]]);
}

function lerpPt(a: Pt, b: Pt, t: number): Pt {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function pinEnds(raw: Pt[], walked: Vec3[]): Vec3[] {
  if (walked.length < 2 || raw.length < 2) return walked;
  const out = walked.map((p) => [p[0], p[1], p[2]] as Vec3);
  out[0] = [raw[0]![0], raw[0]![1], raw[0]![2]];
  const last = raw[raw.length - 1]!;
  out[out.length - 1] = [last[0], last[1], last[2]];
  return out;
}

function pathLength(pts: Array<[number, number, number] | Vec3>): number {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    total += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }
  return total;
}

function drawBranch(authored: ConductionLayout, branch: BranchLayout): Vec3[] {
  const raw = branchPts(authored, branch);
  if (branch.id === "purkinjeL" || branch.id === "purkinjeR") {
    const walked = surfaceChain(branch.id === "purkinjeL" ? "lv" : "rv", raw, 4);
    // A wall walk that wanders is harder than the authored route. Keep the short one.
    if (pathLength(walked) > pathLength(raw) * 1.3) return raw;
    return pinEnds(raw, walked);
  }
  if (branch.id === "rbb" && !/moderator/i.test(branch.name)) return raw;
  // Straight sheet from the His crest to the fork. Projecting these points onto
  // the septal mesh sent the ribbon around the right bundle.
  if (branch.name === "Left bundle (cascade)" || branch.name === "Left septal fascicle") {
    const a = raw[0]!;
    const b = raw[raw.length - 1]!;
    return [a, lerpPt(a, b, 0.5), b];
  }
  // Fascicles keep their authored arc (fork → anterior wall, fork → inferior wall)
  // and pick up a small wall meander. A straight chord from the fork read as a ruler.
  const drawn = organicBranchPoints(authored, branch);
  if (branch.id !== "internodal" && branch.id !== "flutter") return drawn;
  const which = /bachmann/i.test(branch.name) ? "either" : "ra";
  return layOnAtrialWall(drawn, which);
}

function anatomicPathSpecs(authored: ConductionLayout): PathSpec[] {
  const specs: PathSpec[] = [];
  for (const branch of authored.branches) {
    // Drawn path: authored points plus the natural meander of wall-running fibres
    const points = drawBranch(authored, branch);
    if (points.length < 2) continue;
    const taper =
      branch.id === "purkinjeL" ||
      branch.id === "purkinjeR" ||
      branch.id === "accessory" ||
      branch.id === "accessoryR"
        ? "smootherstep"
        : "smoothstep";
    const kent = branch.id === "accessory" || branch.id === "accessoryR";
    const atrial = branch.id === "internodal";
    const leftSheet = branch.id === "lbb" || branch.id === "lbba" || branch.id === "lbbp";
    // His ends near 0.028. The sheet should begin at that caliber and broaden, not step.
    const radiusStart =
      branch.name === "Left bundle (cascade)"
        ? 0.02
        : branch.id === "lbba"
          ? 0.016
          : branch.id === "lbbp"
            ? 0.02
            : branch.radiusStart * (atrial ? 0.5 : 1);
    const radiusEnd =
      branch.name === "Left bundle (cascade)" ? 0.018 : branch.radiusEnd * (atrial ? 0.5 : 1);
    specs.push({
      id: branch.id as SegmentId,
      name: branch.name,
      detail: PATH_DETAIL.get(branch.name) ?? branch.name,
      radiusStart,
      radiusEnd,
      tubularSegments: kent ? 96 : Math.max(40, Math.min(140, points.length * 6)),
      taperEase: leftSheet ? "smootherstep" : taper,
      points,
    });
  }
  const av = authored.landmarks.av;
  const hisPen = authored.landmarks.hisPen;
  if (av && hisPen) {
    const avnrt = avnrtSpecsAt(av, hisPen);
    let insertAt = specs.length;
    for (let i = specs.length - 1; i >= 0; i--) {
      if (specs[i]!.id === "flutter") {
        insertAt = i + 1;
        break;
      }
    }
    specs.splice(insertAt, 0, ...avnrt);
  }
  return specs;
}

function buildAnatomicCurveLayout(authored: ConductionLayout): PathwayCurveLayout {
  const lvFan = new Map<number, PurkinjeFan>();
  const rAttach: Record<number, { parentCurve: number; atU: number }> = {};
  let rbbMidU = 0.5;
  let lbbSeptalCurve = 1;
  let lbbCount = 0;
  for (const branch of authored.branches) {
    if (branch.id === "rbb") {
      if (branch.name === "Right bundle branch") {
        const mid = branch.points.findIndex(
          (p) => "landmark" in p && p.landmark === "rbbMid",
        );
        if (mid >= 0 && branch.points.length > 1) {
          rbbMidU = mid / (branch.points.length - 1);
        }
      }
    } else if (branch.id === "lbb") {
      if (branch.name.toLowerCase().includes("septal")) lbbSeptalCurve = lbbCount;
      lbbCount += 1;
    }
  }

  let pL = 0;
  let pR = 0;
  let septalIndex = 7;
  let kentL = 1;
  let kentR = 0;
  for (const branch of authored.branches) {
    if (branch.id === "purkinjeL") {
      const fan = classifyLvPurkinjeFan(branch.name, startLandmark(branch));
      lvFan.set(pL, fan);
      if (fan === "septal") septalIndex = pL;
      if (branch.name.includes("anterolateral") && branch.name.includes("base")) {
        kentL = pL;
      }
      pL += 1;
    } else if (branch.id === "purkinjeR") {
      const start = startLandmark(branch);
      const end = endLandmark(branch);
      if (end === "purkRTip") kentR = pR;
      if (start === "rbbApex") rAttach[pR] = { parentCurve: 0, atU: 1 };
      else if (start === "rbbMid" || start === "rbbOut") {
        rAttach[pR] = { parentCurve: 0, atU: rbbMidU };
      } else if (start === "modBand") {
        rAttach[pR] = { parentCurve: 1, atU: 1 };
      }
      pR += 1;
    }
  }

  return makePathwayCurveLayout({
    lvFan: (ci) => lvFan.get(ci) ?? null,
    rAttach,
    rbbIntra: { 1: { parentCurve: 0, atU: rbbMidU } },
    septalAttach: {
      curveIndex: septalIndex,
      parentCurve: lbbSeptalCurve,
      atU: 1,
    },
    kentPurk: { accessory: kentL, accessoryR: kentR },
  });
}

/** One His–Purkinje fibre and the fibre it takes off from. */
type HpsNode = {
  id: SegmentId;
  ci: number;
  len: number;
  parent: { id: SegmentId; ci: number; atU: number } | null;
  hasChildren: boolean;
  /** Arc length from the segment's first fibre to this fibre's start. */
  segOffset: number;
};

/** Upstream-first: a takeoff landmark is matched on the proximal tract before a sibling twig. */
const HPS_PARENT_SEGS: Partial<Record<SegmentId, SegmentId[]>> = {
  his: ["his"],
  rbb: ["his", "rbb"],
  lbb: ["his", "lbb"],
  lbba: ["lbb"],
  lbbp: ["lbb"],
  purkinjeR: ["rbb", "purkinjeR"],
  purkinjeL: ["lbba", "lbbp", "lbb", "purkinjeL"],
};

const hpsKey = (id: SegmentId, ci: number) => `${id}:${ci}`;

function nearestU(curve: THREE.Curve<THREE.Vector3>, p: THREE.Vector3): number {
  const tmp = new THREE.Vector3();
  let bestU = 0;
  let bestD = Infinity;
  const n = 240;
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    const d = curve.getPointAt(u, tmp).distanceToSquared(p);
    if (d < bestD) {
      bestD = d;
      bestU = u;
    }
  }
  return bestU;
}

/**
 * Fibre tree from the authored landmarks: each fibre's parent is the upstream
 * fibre that passes through its starting landmark.
 */
function buildHpsTree(
  authored: ConductionLayout,
  curveNames: { id: SegmentId; ci: number; name: string }[],
  curvesBySegment: Map<SegmentId, THREE.Curve<THREE.Vector3>[]>,
): Map<string, HpsNode> {
  const tree = new Map<string, HpsNode>();
  const branchFor = (id: SegmentId, name: string) =>
    authored.branches.find((b) => b.id === id && b.name === name);
  const landmarksOf = (id: SegmentId, name: string): string[] =>
    (branchFor(id, name)?.points ?? []).map((p) => ("landmark" in p ? p.landmark : ""));

  for (const c of curveNames) {
    if (!HPS_PARENT_SEGS[c.id]) continue;
    const curve = curvesBySegment.get(c.id)?.[c.ci];
    if (!curve) continue;
    tree.set(hpsKey(c.id, c.ci), {
      id: c.id,
      ci: c.ci,
      len: Math.max(1e-3, curve.getLength()),
      parent: null,
      hasChildren: false,
      segOffset: 0,
    });
  }

  for (const c of curveNames) {
    const node = tree.get(hpsKey(c.id, c.ci));
    if (!node) continue;
    const start = landmarksOf(c.id, c.name)[0];
    if (!start) continue;
    found: for (const pid of HPS_PARENT_SEGS[c.id]!) {
      for (const pc of curveNames) {
        if (pc.id !== pid || (pc.id === c.id && pc.ci === c.ci)) continue;
        const idx = landmarksOf(pc.id, pc.name).indexOf(start);
        if (idx <= 0) continue;
        const parentCurve = curvesBySegment.get(pc.id)?.[pc.ci];
        const childCurve = curvesBySegment.get(c.id)?.[c.ci];
        if (!parentCurve || !childCurve) continue;
        const atU = nearestU(parentCurve, childCurve.getPointAt(0, new THREE.Vector3()));
        node.parent = { id: pc.id, ci: pc.ci, atU };
        const pn = tree.get(hpsKey(pc.id, pc.ci));
        if (pn) pn.hasChildren = true;
        break found;
      }
    }
  }

  const offsetOf = (n: HpsNode, depth = 0): number => {
    if (!n.parent || n.parent.id !== n.id || depth > 32) return 0;
    const p = tree.get(hpsKey(n.parent.id, n.parent.ci));
    return p ? offsetOf(p, depth + 1) + n.parent.atU * p.len : 0;
  };
  for (const n of tree.values()) n.segOffset = offsetOf(n);
  return tree;
}

function lmOr(
  authored: ConductionLayout | null,
  key: string,
  fallback: [number, number, number],
): [number, number, number] {
  const p = authored?.landmarks[key];
  return p ? [p[0], p[1], p[2]] : fallback;
}

function makeCurve(points: [number, number, number][]): THREE.Curve<THREE.Vector3> {
  const vecs = points.map(([x, y, z]) => new THREE.Vector3(x, y, z));
  // Centripetal avoids the end-loop / overshoot common with "catmullrom" + tension,
  // which made distal vectors aim sideways or backward near fiber tips.
  return new THREE.CatmullRomCurve3(vecs, false, "centripetal", 0.5);
}

/**
 * Direction of travel along a curve toward a parametric terminus.
 * Prefer a finite look-ahead toward uEnd over getTangentAt(), which is unreliable
 * near endpoints (and after Catmull-Rom curls).
 */
function travelDirAt(
  curve: THREE.Curve<THREE.Vector3>,
  u: number,
  uEnd: number,
): THREE.Vector3 {
  const u0 = THREE.MathUtils.clamp(u, 0, 1);
  const end = THREE.MathUtils.clamp(uEnd, 0, 1);
  const toward = Math.sign(end - u0) || (end >= 0.5 ? 1 : -1);
  const span = 0.08;

  let from = u0;
  let to = THREE.MathUtils.clamp(u0 + toward * span, 0, 1);
  // Already at / past the tip: sample the last segment leading into the end
  if (Math.abs(to - from) < 1e-5) {
    to = end;
    from = THREE.MathUtils.clamp(end - toward * span, 0, 1);
  }

  const a = curve.getPointAt(from, new THREE.Vector3());
  const b = curve.getPointAt(to, new THREE.Vector3());
  const dir = b.sub(a);
  if (dir.lengthSq() > 1e-10) return dir.normalize();

  // Ultra-short leftover: chord from a bit before the tip into the tip
  const tip = curve.getPointAt(end, new THREE.Vector3());
  const prev = curve.getPointAt(
    THREE.MathUtils.clamp(end - toward * Math.max(span, 0.02), 0, 1),
    new THREE.Vector3(),
  );
  const fallback = tip.sub(prev);
  if (fallback.lengthSq() > 1e-10) return fallback.normalize();
  return new THREE.Vector3(0, toward > 0 ? -1 : 1, 0);
}

/** Tube with radius taper along the path (same approach as cath-view) */
function createTaperedTubeGeometry(
  curve: THREE.Curve<THREE.Vector3>,
  tubularSegments: number,
  radiusStart: number,
  radiusEnd: number,
  radialSegments: number,
  taperEase: "smoothstep" | "smootherstep" = "smoothstep",
): THREE.BufferGeometry {
  const frames = curve.computeFrenetFrames(tubularSegments, false);
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const normal = new THREE.Vector3();
  const vertex = new THREE.Vector3();

  for (let i = 0; i <= tubularSegments; i++) {
    const t = i / tubularSegments;
    const p = curve.getPointAt(t);
    const N = frames.normals[i]!;
    const B = frames.binormals[i]!;
    // smootherstep = C² ease — gentler shoulders so thick→thin doesn't kink
    const mix =
      taperEase === "smootherstep"
        ? t * t * t * (t * (t * 6 - 15) + 10)
        : t * t * (3 - 2 * t);
    const radius = THREE.MathUtils.lerp(radiusStart, radiusEnd, mix);

    for (let j = 0; j <= radialSegments; j++) {
      const v = j / radialSegments;
      const angle = v * Math.PI * 2;
      const sin = Math.sin(angle);
      const cos = -Math.cos(angle);

      normal.x = cos * N.x + sin * B.x;
      normal.y = cos * N.y + sin * B.y;
      normal.z = cos * N.z + sin * B.z;
      normal.normalize();

      vertex.x = p.x + radius * normal.x;
      vertex.y = p.y + radius * normal.y;
      vertex.z = p.z + radius * normal.z;

      positions.push(vertex.x, vertex.y, vertex.z);
      normals.push(normal.x, normal.y, normal.z);
      uvs.push(t, v);
    }
  }

  for (let i = 0; i < tubularSegments; i++) {
    for (let j = 0; j < radialSegments; j++) {
      const a = i * (radialSegments + 1) + j;
      const b = (i + 1) * (radialSegments + 1) + j;
      const c = (i + 1) * (radialSegments + 1) + j + 1;
      const d = i * (radialSegments + 1) + j + 1;
      indices.push(a, b, d, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setIndex(indices);
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  return geo;
}

function createPathMesh(spec: PathSpec): THREE.Mesh {
  const curve = spec.buildCurve?.() ?? makeCurve(spec.points);
  const pathPoints: [number, number, number][] = spec.buildCurve
    ? curve.getSpacedPoints(32).map((p) => [p.x, p.y, p.z] as [number, number, number])
    : spec.points;
  const geo = createTaperedTubeGeometry(
    curve,
    spec.tubularSegments ?? 48,
    spec.radiusStart,
    spec.radiusEnd,
    spec.id === "flutter" ? 6 : 10,
    spec.taperEase ?? "smoothstep",
  );
  const isFlutter = spec.id === "flutter";
  const isAccessory = spec.id === "accessory" || spec.id === "accessoryR";
  const isAvnrt = spec.id === "avnrtSlow" || spec.id === "avnrtFast";
  // Slow/fast limbs: grey inside the AV sphere; accessory stays vivid purple
  const color = isFlutter || isAvnrt ? 0x9aa4ae : SEGMENT_COLORS[spec.id];
  const mat = new THREE.MeshStandardMaterial({
    color,
    roughness: isFlutter || isAvnrt ? 0.55 : 0.35,
    metalness: isFlutter || isAvnrt ? 0.05 : 0.08,
    emissive: isFlutter || isAvnrt ? 0x3a4550 : color,
    emissiveIntensity: isFlutter || isAvnrt ? 0.1 : 0.12,
    transparent: true,
    opacity: isFlutter ? 0.45 : isAccessory || isAvnrt ? 0.55 : 0.95,
    depthWrite: isFlutter || isAvnrt ? false : true,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = spec.name;
  mesh.userData.segmentId = spec.id;
  mesh.userData.segmentName = spec.name;
  mesh.userData.segmentDetail = spec.detail;
  mesh.userData.isConduction = true;
  mesh.userData.baseEmissive = isFlutter || isAvnrt ? 0.1 : 0.12;
  mesh.userData.curve = curve;
  mesh.userData.pathPoints = pathPoints;
  if (isAvnrt) {
    mesh.renderOrder = 3; // above translucent AV halo
  }
  return mesh;
}

function createNode(
  position: [number, number, number],
  radius: number,
  color: number,
  name: string,
  detail: string,
  id: SegmentId,
): THREE.Mesh {
  const mat = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.3,
    metalness: 0.1,
    emissive: color,
    emissiveIntensity: 0.4,
    transparent: true,
    opacity: 0.95,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 20, 16), mat);
  mesh.position.set(...position);
  mesh.name = name;
  mesh.userData.segmentId = id;
  mesh.userData.segmentName = name;
  mesh.userData.segmentDetail = detail;
  mesh.userData.isConduction = true;
  mesh.userData.baseEmissive = 0.4;
  return mesh;
}

/**
 * Myocardial vector-field ellipsoid — see heartEllipsoid.ts (re-exported above).
 * Samples and pathways live in the thick wall between endo and epi.
 */

/** Translucent thick cardiac shell — outer epi + inner endo, hollow cavity + flat septal wall. */
function createEllipsoidHeartShell(): THREE.Group {
  const group = new THREE.Group();
  group.name = "heartShell";

  const { center, radius, outerLimit, innerLimit } = FIELD_ELLIPSOID;
  const sOut = Math.sqrt(outerLimit);
  const sIn = Math.sqrt(innerLimit);

  const matOuter = new THREE.MeshStandardMaterial({
    color: 0x5a3038,
    roughness: 0.62,
    metalness: 0.02,
    transparent: true,
    opacity: 0.32,
    side: THREE.FrontSide,
    depthWrite: false,
  });
  const matInner = new THREE.MeshStandardMaterial({
    color: 0x3a1820,
    roughness: 0.7,
    metalness: 0.0,
    transparent: true,
    opacity: 0.45,
    side: THREE.BackSide,
    depthWrite: false,
  });

  const outer = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 36), matOuter);
  outer.name = "heartBody";
  outer.position.copy(center);
  outer.scale.set(radius.x * sOut * 1.02, radius.y * sOut * 1.02, radius.z * sOut * 1.02);
  group.add(outer);

  const inner = new THREE.Mesh(new THREE.SphereGeometry(1, 40, 28), matInner);
  inner.name = "heartCavity";
  inner.position.copy(center);
  // Slightly inside the field inner bound so Purkinje sit in the wall, not the void
  inner.scale.set(radius.x * sIn * 0.98, radius.y * sIn * 0.98, radius.z * sIn * 0.98);
  group.add(inner);

  // Septal endo/myocardium — hourglass flush with endocardial cavity
  group.add(createSeptumWallMesh());

  return group;
}

function createHeartShell(layout: HeartStyle): THREE.Group {
  if (layout === "anatomic") return createAnatomicHeartGroup();
  return createEllipsoidHeartShell();
}

/** His-aligned septal endo/myocardium — rim on cavity; not a hover target. */
function createSeptumWallMesh(): THREE.Mesh {
  const matSeptum = new THREE.MeshStandardMaterial({
    color: 0x3a1820,
    roughness: 0.72,
    metalness: 0.0,
    transparent: true,
    opacity: 0.45,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const septum = new THREE.Mesh(buildSeptumWallGeometry(), matSeptum);
  septum.name = "ivSeptum";
  // Part of the heart shell visually — do not steal hover from His–Purkinje tracts
  septum.raycast = () => {};
  return septum;
}

/** Keep shell locked to the field ellipsoid (pathways are authored inside that volume). */
function fitHeartShellToPathways(heartShell: THREE.Group, _pathways: THREE.Object3D): void {
  const { center, radius, outerLimit, innerLimit } = FIELD_ELLIPSOID;
  const sOut = Math.sqrt(outerLimit);
  const sIn = Math.sqrt(innerLimit);

  const outer = heartShell.getObjectByName("heartBody") as THREE.Mesh | undefined;
  if (outer) {
    outer.position.copy(center);
    outer.scale.set(radius.x * sOut * 1.02, radius.y * sOut * 1.02, radius.z * sOut * 1.02);
  }
  const inner = heartShell.getObjectByName("heartCavity") as THREE.Mesh | undefined;
  if (inner) {
    inner.position.copy(center);
    inner.scale.set(radius.x * sIn * 0.98, radius.y * sIn * 0.98, radius.z * sIn * 0.98);
  }
}

/**
 * In-chest physiologic pose: long axis oblique with apex left, inferior, and anterior.
 * Authored apex is the −Y pole; negative X rotation tips −Y toward +Z (anterior).
 */
export function applyAnatomicOrientation(target: THREE.Object3D): void {
  target.rotation.order = "ZYX";
  // Less roll than a full side-lie so the long axis still reads inferiorly
  target.rotation.z = THREE.MathUtils.degToRad(ANATOMIC_EULER_DEG.z); // toward patient's left
  target.rotation.x = THREE.MathUtils.degToRad(ANATOMIC_EULER_DEG.x); // tip apex anteriorly
  target.rotation.y = THREE.MathUtils.degToRad(ANATOMIC_EULER_DEG.y);
}

const BEAD_CORE = new THREE.Color(0xffffff);

function createPulseSprite(radius = 0.05, color = 0xffffff): THREE.Mesh {
  const mat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
    // Beads sit inside the wall; the field overlay is on the wall surface in front.
    depthTest: false,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 10), mat);
  mesh.name = "pulse";
  mesh.renderOrder = 12;
  mesh.visible = false;
  return mesh;
}

export type ConductionSystem = {
  root: THREE.Group;
  heartShell: THREE.Group;
  pulse: THREE.Mesh;
  setSegmentActive: (opts: {
    active: SegmentId[];
    tCycle: number;
    finding?: string;
    mark?: string;
    cycleSec?: number;
    branches?: import("./pathwayTiming").BranchWindow[];
    intensity?: number;
    lesionIds?: SegmentId[];
    passiveEngage?: { left: number; right: number; laf: number; lpf: number };
  }) => void;
  updateImpulse: (opts: {
    tCycle: number;
    active: SegmentId[];
    finding?: string;
    mark?: string;
    cycleSec?: number;
    branches?: import("./pathwayTiming").BranchWindow[];
    lesionIds?: SegmentId[];
  }) => void;
  getPathwayProbes: () => PathwayProbePoint[];
  /** World-space anchor for a nodal landmark (after model centering). */
  getLandmarkWorld: (id: "sa" | "av") => THREE.Vector3;
  getActiveFronts: (opts: {
    tCycle: number;
    finding?: string;
    mark?: string;
    active?: SegmentId[];
    cycleSec?: number;
    branches?: import("./pathwayTiming").BranchWindow[];
    lesionIds?: SegmentId[];
  }) => import("./pathwayTiming").ActiveFront[];
  setSegmentVisibility: (id: SegmentId, visible: boolean) => void;
  setAccessoryVisible: (visible: boolean, side?: "left" | "right" | "both") => void;
  /** Enlarge / translucify AV node when dual pathways are shown (AVNRT). */
  setAvNodeEmphasis: (emphasized: boolean) => void;
  /** Highlight AV-nodal (supra-His) vs infra-His block level */
  setBlockSite: (site: "none" | "supra-his" | "infra-his") => void;
  /** Place lesion markers on blocked bundle / fascicle segments */
  setBranchBlocks: (segmentIds: SegmentId[]) => void;
  updateBlockSitePulse: (timeSec: number) => void;
  resetGlow: () => void;
  layout: HeartStyle;
  getCurveLayout: () => PathwayCurveLayout;
  kentVentTip: { left: [number, number, number]; right: [number, number, number] };
};

type CurveEntry = {
  id: SegmentId;
  curve: THREE.Curve<THREE.Vector3>;
  color: number;
  radiusStart: number;
  radiusEnd: number;
  taperEase: "smoothstep" | "smootherstep";
};

/** Branch thickness at parametric u, using the same taper as the tube mesh. */
function radiusAlong(
  radiusStart: number,
  radiusEnd: number,
  u: number,
  ease: "smoothstep" | "smootherstep",
): number {
  const t = THREE.MathUtils.clamp(u, 0, 1);
  const mix =
    ease === "smootherstep" ? t * t * t * (t * (t * 6 - 15) + 10) : t * t * (3 - 2 * t);
  return THREE.MathUtils.lerp(radiusStart, radiusEnd, mix);
}

const WALL_MEANDER = new Set<SegmentId>(["rbb", "lbb", "lbba", "lbbp", "purkinjeL", "purkinjeR"]);

function smoothEllipsoidWall(spec: PathSpec): PathSpec {
  if (spec.buildCurve || !WALL_MEANDER.has(spec.id)) return spec;
  // Moderator crosses the RV cavity on purpose. Keep that course, but draw it as
  // one polyline so a spline can't open a gap.
  if (/moderator/i.test(spec.name)) {
    const laid = densifyLinear(spec.points);
    return { ...spec, points: laid, buildCurve: () => new PolylineCurve3(laid) };
  }
  const points = spec.points;
  const start = points[0]!;
  const end = points[points.length - 1]!;
  // Right bundle: one curve on the septal face. Past-the-rim samples fold the cord.
  if (spec.id === "rbb") {
    const laid = septalFaceArc(start, end, -1);
    return { ...spec, points: laid, buildCurve: () => new PolylineCurve3(laid) };
  }
  // Fascicles: one geodesic on the LV endocardium, pinned to the Purkinje origin.
  if (spec.id === "lbba" || spec.id === "lbbp") {
    const laid = shellArc(start, end, LV_ENDO_N2);
    return { ...spec, points: laid, buildCurve: () => new PolylineCurve3(laid) };
  }
  // Free-wall Purkinje: one bow on the endocardial shell. The geodesic between
  // the same ends is nearly a straight chord and ignores the wall's curve.
  if ((spec.id === "purkinjeL" || spec.id === "purkinjeR") && !/septal/i.test(spec.name)) {
    const laid = ellipsoidBow(start, end, LV_ENDO_N2, 48, spec.id === "purkinjeR" ? -1 : 1);
    return {
      ...spec,
      points: laid,
      tubularSegments: Math.max(spec.tubularSegments ?? 48, 80),
      buildCurve: () => new PolylineCurve3(laid),
    };
  }
  // Septal twigs follow the curved septal face instead of a straight chord.
  if ((spec.id === "purkinjeL" || spec.id === "purkinjeR") && /septal/i.test(spec.name)) {
    const laid = septalFaceArc(start, end, spec.id === "purkinjeR" ? -1 : 1, 36);
    return { ...spec, points: laid, buildCurve: () => new PolylineCurve3(laid) };
  }
  const septal = spec.id === "lbb" || /septal/i.test(spec.name);
  // A shellClimb result is already one arc. Running it through the geodesic
  // again creases the tube at every sample.
  const alreadyArc = points.length > 6;
  const laid = septal
    ? densifyLinear(points)
    : alreadyArc
      ? dedupePoints(points)
      : geodesicChain(points, LV_ENDO_N2);
  return {
    ...spec,
    points: laid,
    buildCurve: () => new PolylineCurve3(laid),
  };
}

export function createConductionSystem(layout: HeartStyle = "anatomic"): ConductionSystem {
  const root = new THREE.Group();
  root.name = layout === "anatomic" ? "conductionSystemAnatomic" : "conductionSystem";
  const authored = layout === "anatomic" ? seedConductionLayout() : null;
  const curveLayout =
    layout === "anatomic" && authored
      ? buildAnatomicCurveLayout(authored)
      : DEFAULT_PATHWAY_CURVE_LAYOUT;
  const pathList = authored
    ? anatomicPathSpecs(roundSharpTractCorners(authored))
    : PATHS.map(smoothEllipsoidWall);
  const A = ANATOMIC_LANDMARKS;
  const saPt = authored ? lmOr(authored, "sa", A.sa) : SA;
  const avPt = authored ? lmOr(authored, "av", A.av) : AV;
  const hisPenPt = authored ? lmOr(authored, "hisPen", A.hisPen) : HIS_PEN;
  const purkRTipPt = authored ? lmOr(authored, "purkRTip", A.purkRTip) : PURK_R_FW_SUP_TIP;
  const purkLTipPt = authored ? lmOr(authored, "purkLAntBase", A.purkLAntBase) : PURK_L_ANT_BASE_TIP;
  const kentVentTip = {
    left: purkLTipPt,
    right: purkRTipPt,
  };

  const heartShell = createHeartShell(layout);
  root.add(heartShell);

  const pathways = new THREE.Group();
  pathways.name = "pathways";

  const curveEntries: CurveEntry[] = [];
  const curveNames: { id: SegmentId; ci: number; name: string }[] = [];
  const curvesBySegment = new Map<SegmentId, THREE.Curve<THREE.Vector3>[]>();
  /** Tube radius of each curve, so an impulse arrow can match the branch it is on. */
  const radiusByCurve = new Map<string, { start: number; end: number; ease: CurveEntry["taperEase"] }>();

  for (const path of pathList) {
    const mesh = createPathMesh(path);
    pathways.add(mesh);
    const curve = mesh.userData.curve as THREE.Curve<THREE.Vector3>;
    const list = curvesBySegment.get(path.id) ?? [];
    mesh.userData.curveIndex = list.length;
    radiusByCurve.set(`${path.id}:${list.length}`, {
      start: path.radiusStart,
      end: path.radiusEnd,
      ease: path.taperEase ?? "smoothstep",
    });
    list.push(curve);
    curvesBySegment.set(path.id, list);
    curveEntries.push({
      id: path.id,
      curve,
      color: SEGMENT_COLORS[path.id],
      radiusStart: path.radiusStart,
      radiusEnd: path.radiusEnd,
      taperEase: path.taperEase ?? "smoothstep",
    });
    curveNames.push({ id: path.id, ci: list.length - 1, name: path.name });
  }

  const hpsTree = authored ? buildHpsTree(authored, curveNames, curvesBySegment) : new Map<string, HpsNode>();
  /** Longest fibre chain inside each segment — the segment's window covers it end to end. */
  const hpsSegReach = new Map<SegmentId, number>();
  for (const n of hpsTree.values()) {
    hpsSegReach.set(n.id, Math.max(hpsSegReach.get(n.id) ?? 0, n.segOffset + n.len));
  }

  type CurveWin = { t0: number; t1: number; hasChildren: boolean };

  /**
   * Window for one fibre. Anterograde His–Purkinje fibres start the instant the
   * parent bead reaches their takeoff and travel at their segment's speed, so a
   * split reads as one bead continuing into its daughters.
   */
  function curveImpulseWindow(
    b: import("./pathwayTiming").BranchWindow,
    ci: number,
    branches: import("./pathwayTiming").BranchWindow[],
    lesions: Set<SegmentId>,
    memo: Map<string, CurveWin | null>,
    depth = 0,
  ): CurveWin | null {
    const memoKey = `${b.id}:${ci}:${b.reverse ? "r" : "a"}:${b.t0.toFixed(4)}`;
    if (memo.has(memoKey)) return memo.get(memoKey)!;
    const base = effectiveImpulseWindow(b, branches, lesions, ci, undefined, curveLayout);
    const node = hpsTree.get(hpsKey(b.id, ci));
    if (!base || !node || b.reverse || b.group === "ectopy" || depth > 24) {
      const out = base ? { ...base, hasChildren: !!node?.hasChildren } : null;
      memo.set(memoKey, out);
      return out;
    }
    const reach = hpsSegReach.get(b.id) ?? node.len;
    const k = Math.max(0.018, b.t1 - b.t0) / Math.max(1e-3, reach);
    let start = base.t0;
    const p = node.parent;
    if (p && p.id === b.id) {
      const pw = curveImpulseWindow(b, p.ci, branches, lesions, memo, depth + 1);
      if (pw) start = pw.t0 + p.atU * (pw.t1 - pw.t0);
    } else if (p && !lesions.has(p.id)) {
      let parentB: import("./pathwayTiming").BranchWindow | null = null;
      for (const pb of branches) {
        if (pb.id !== p.id || pb.reverse) continue;
        if (pb.curveIndex != null && pb.curveIndex !== p.ci) continue;
        if (pb.t0 > b.t0 + 1e-6) continue;
        // Same cascade only — an earlier beat's bundle is not this fibre's parent.
        if (pb.t1 < b.t0 - 0.05) continue;
        if (!parentB || pb.t0 > parentB.t0) parentB = pb;
      }
      const pw = parentB ? curveImpulseWindow(parentB, p.ci, branches, lesions, memo, depth + 1) : null;
      if (pw) start = pw.t0 + p.atU * (pw.t1 - pw.t0);
    }
    const out = {
      t0: start,
      t1: Math.min(0.995, start + Math.max(0.006, node.len * k)),
      hasChildren: node.hasChildren,
    };
    memo.set(memoKey, out);
    return out;
  }

  /** A segment-wide window yields a fibre that has its own dedicated window (e.g. Kent tip ray). */
  function hasDedicatedCurve(
    branches: import("./pathwayTiming").BranchWindow[],
    b: import("./pathwayTiming").BranchWindow,
    ci: number,
  ): boolean {
    if (b.curveIndex != null) return false;
    return branches.some(
      (x) => x !== b && x.id === b.id && x.curveIndex === ci && !!x.reverse === !!b.reverse,
    );
  }

  /** A fibre that feeds daughters hands its bead off at the split — no tip hold. */
  function tipHoldFor(
    b: import("./pathwayTiming").BranchWindow,
    ci: number,
    win: { hasChildren?: boolean },
    tipHold: number,
    holdScale: number,
  ): number {
    if (b.reverse || !hpsTree.has(hpsKey(b.id, ci))) return tipHold * holdScale;
    return win.hasChildren ? 0 : Math.min(tipHold * holdScale, 0.012);
  }

  const saMain = createNode(saPt, 0.055, SEGMENT_COLORS.sa, "SA node", "SVC–RA junction · primary pacemaker", "sa");
  const saSup = createNode(
    authored ? lmOr(authored, "saSup", A.saSup) : [-0.48, 0.68, 0.18],
    0.032,
    SEGMENT_COLORS.sa,
    "SA node (superior pole)",
    "Superior extent along sulcus terminalis",
    "sa",
  );
  const saInf = createNode(
    authored ? lmOr(authored, "saInf", A.saInf) : [-0.55, 0.48, 0.28],
    0.028,
    SEGMENT_COLORS.sa,
    "SA node (inferior pole)",
    "Inferior extent along sulcus terminalis",
    "sa",
  );
  const avNode = createNode(
    avPt,
    AV_R,
    SEGMENT_COLORS.av,
    "AV node",
    "Triangle of Koch · compact node · delay & filter",
    "av",
  );

  // Larger translucent halo — dual pathways wrap on this surface during AVNRT
  const avHalo = new THREE.Mesh(
    new THREE.SphereGeometry(AV_HALO_R, 32, 24),
    new THREE.MeshStandardMaterial({
      color: SEGMENT_COLORS.av,
      roughness: 0.45,
      metalness: 0.05,
      emissive: SEGMENT_COLORS.av,
      emissiveIntensity: 0.12,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
  );
  avHalo.name = "AV node halo";
  avHalo.position.set(...avPt);
  avHalo.visible = false;
  avHalo.userData.isAvHalo = true;
  avHalo.userData.isConduction = false;
  avHalo.renderOrder = 1;

  const junctions: THREE.Group[] = [];

  pathways.add(saMain, saSup, saInf, avNode, avHalo, ...junctions);
  root.add(pathways);

  const segmentVis: Partial<Record<SegmentId, boolean>> = {};
  for (const g of SEGMENT_META) segmentVis[g.id] = g.defaultOn;

  // Animated “block level” markers (supra-His vs infra-His)
  const blockSiteGroup = new THREE.Group();
  blockSiteGroup.name = "blockSite";
  blockSiteGroup.visible = false;

  function makeBlockMarker(color: number, label: string, tangent: [number, number, number]): THREE.Group {
    const g = new THREE.Group();
    const n = new THREE.Vector3(...tangent).normalize();
    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);

    const disc = new THREE.Mesh(
      new THREE.CircleGeometry(0.1, 28),
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.45,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    disc.setRotationFromQuaternion(quat);
    const rim = new THREE.Mesh(
      new THREE.RingGeometry(0.09, 0.11, 28),
      new THREE.MeshBasicMaterial({
        color: 0xffe8ec,
        transparent: true,
        opacity: 0.9,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    rim.setRotationFromQuaternion(quat);
    g.add(disc, rim);

    const hatch = new THREE.Mesh(
      new THREE.PlaneGeometry(0.14, 0.014),
      new THREE.MeshBasicMaterial({
        color: 0xfff6f8,
        transparent: true,
        opacity: 0.95,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    hatch.setRotationFromQuaternion(quat);
    g.add(hatch);
    const hatch2 = hatch.clone();
    hatch2.rotateZ(Math.PI / 2);
    g.add(hatch2);

    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 64;
    const ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, 256, 64);
    ctx.font = "600 26px Outfit, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#e8eef2";
    ctx.fillText(label, 128, 32);
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: new THREE.CanvasTexture(canvas),
        transparent: true,
        depthTest: false,
        depthWrite: false,
      }),
    );
    sprite.scale.set(0.55, 0.14, 1);
    sprite.position.set(0.2, 0.08, 0.05);
    g.add(sprite);
    return g;
  }

  // Plane normals ≈ conduction direction at the block level
  const supraMarker = makeBlockMarker(0xff7a4a, "Block · supra-His", [0.15, -0.9, 0.2]);
  supraMarker.position.set(...avPt);
  supraMarker.position.y += 0.02;
  const infraMarker = makeBlockMarker(0xff5e6c, "Block · infra-His", [0.05, -0.95, 0.15]);
  infraMarker.position.set(...hisPenPt);
  blockSiteGroup.add(supraMarker, infraMarker);
  root.add(blockSiteGroup);

  let blockSiteMode: "none" | "supra-his" | "infra-his" = "none";

  function setBlockSite(site: "none" | "supra-his" | "infra-his") {
    blockSiteMode = site;
    blockSiteGroup.visible = site !== "none";
    supraMarker.visible = site === "supra-his";
    infraMarker.visible = site === "infra-his";
  }

  const branchLesionGroup = new THREE.Group();
  branchLesionGroup.name = "branchLesions";
  root.add(branchLesionGroup);

  function makeBranchLesionMarker(color: number, label: string, tangent: THREE.Vector3): THREE.Group {
    const g = new THREE.Group();

    // Thin disc cutting across the conduction tract (normal ≈ travel direction)
    const disc = new THREE.Mesh(
      new THREE.CircleGeometry(0.09, 28),
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    const rim = new THREE.Mesh(
      new THREE.RingGeometry(0.082, 0.098, 28),
      new THREE.MeshBasicMaterial({
        color: 0xffe8ec,
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    // Default CircleGeometry faces +Z; aim +Z along pathway tangent
    const n = tangent.clone().normalize();
    if (n.lengthSq() < 1e-8) n.set(0, 1, 0);
    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
    disc.setRotationFromQuaternion(quat);
    rim.setRotationFromQuaternion(quat);
    g.add(disc, rim);

    // Small hatch on the plane to read as a “cut”
    const hatch = new THREE.Mesh(
      new THREE.PlaneGeometry(0.12, 0.012),
      new THREE.MeshBasicMaterial({
        color: 0xfff6f8,
        transparent: true,
        opacity: 0.9,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    hatch.setRotationFromQuaternion(quat);
    g.add(hatch);
    const hatch2 = hatch.clone();
    hatch2.rotateZ(Math.PI / 2);
    g.add(hatch2);

    const canvas = document.createElement("canvas");
    canvas.width = 192;
    canvas.height = 48;
    const ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, 192, 48);
    ctx.font = "600 22px Outfit, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#f0e6e8";
    ctx.fillText(label, 96, 24);
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: new THREE.CanvasTexture(canvas),
        transparent: true,
        depthTest: false,
        depthWrite: false,
      }),
    );
    sprite.scale.set(0.42, 0.11, 1);
    sprite.position.copy(n.clone().multiplyScalar(0.02)).add(new THREE.Vector3(0.12, 0.05, 0));
    g.add(sprite);
    return g;
  }

  const LESION_LABEL: Partial<Record<SegmentId, string>> = {
    rbb: "Block · RBB",
    lbb: "Block · LBB",
    lbba: "Block · LAF",
    lbbp: "Block · LPF",
  };

  function setBranchBlocks(segmentIds: SegmentId[]) {
    while (branchLesionGroup.children.length) {
      branchLesionGroup.remove(branchLesionGroup.children[0]!);
    }
    const unique = [...new Set(segmentIds)];
    for (const id of unique) {
      const curves = curvesBySegment.get(id);
      if (!curves?.length) continue;
      // Fascicles: just past the LBB fork so the cut sits on that fascicle alone.
      // Main bundles: mid-trunk, clear of the His bifurcation.
      const curve = curves[0]!;
      const fascicle = id === "lbba" || id === "lbbp";
      const u = fascicle
        ? Math.min(0.3, 0.07 / Math.max(1e-3, curve.getLength()))
        : id === "lbb"
          ? 0.55
          : 0.3;
      const pt = curve.getPointAt(u);
      const tangent = curve.getTangentAt(u).normalize();
      const marker = makeBranchLesionMarker(
        SEGMENT_COLORS[id] ?? 0xff6680,
        LESION_LABEL[id] ?? `Block · ${id}`,
        tangent,
      );
      marker.userData.baseScale = fascicle ? 0.65 : 1;
      marker.position.copy(pt);
      branchLesionGroup.add(marker);

      // Dim proximal pathway meshes for this segment
      pathways.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        if (obj.userData.segmentId !== id) return;
        const mat = obj.material;
        if (mat instanceof THREE.MeshStandardMaterial) {
          mat.color.setHex(0x4a5058);
          mat.emissive.setHex(0x2a1018);
          mat.emissiveIntensity = 0.2;
          mat.opacity = 0.45;
          mat.transparent = true;
          obj.userData.lesioned = true;
        }
      });
    }
    // Restore non-lesioned pathways that may have been dimmed previously
    pathways.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const id = obj.userData.segmentId as SegmentId | undefined;
      if (!id || unique.includes(id)) return;
      if (!obj.userData.lesioned) return;
      obj.userData.lesioned = false;
      const mat = obj.material;
      if (mat instanceof THREE.MeshStandardMaterial) {
        mat.color.setHex(SEGMENT_COLORS[id] ?? 0xffffff);
        mat.emissive.setHex(SEGMENT_COLORS[id] ?? 0xffffff);
        mat.emissiveIntensity = Number(obj.userData.baseEmissive ?? 0.12);
        mat.opacity = id === "accessory" || id === "accessoryR" || id === "avnrtSlow" || id === "avnrtFast" ? 0.55 : id === "flutter" ? 0.45 : 0.95;
        mat.transparent = true;
      }
    });
    branchLesionGroup.visible = unique.length > 0;
  }

  function updateBlockSitePulse(timeSec: number) {
    if (blockSiteMode === "none" && branchLesionGroup.children.length === 0) return;
    if (blockSiteMode !== "none") {
      const m = blockSiteMode === "supra-his" ? supraMarker : infraMarker;
      const pulse = 0.85 + 0.15 * Math.sin(timeSec * 4.2);
      m.scale.setScalar(pulse);
      m.traverse((obj) => {
        if (obj instanceof THREE.Mesh && obj.material instanceof THREE.MeshBasicMaterial) {
          obj.material.opacity = 0.55 + 0.4 * (0.5 + 0.5 * Math.sin(timeSec * 5));
        }
      });
    }
    for (let i = 0; i < branchLesionGroup.children.length; i++) {
      const child = branchLesionGroup.children[i]!;
      const pulse = 0.9 + 0.12 * Math.sin(timeSec * 4.5 + i);
      child.scale.setScalar(pulse * Number(child.userData.baseScale ?? 1));
    }
  }

  if (layout !== "anatomic") {
    const guides = new THREE.Group();
    guides.name = "anatomyGuides";
    for (const g of ANATOMY_GUIDES) {
      guides.add(createGuideMesh(g));
    }
    root.add(guides);
  }

  // Pool of pulses for parallel branch fronts (AVRT expands many Purkinje rays + Kent)
  const PULSE_POOL = layout === "anatomic" ? 96 : 48;
  const pulsePool: THREE.Mesh[] = [];
  for (let i = 0; i < PULSE_POOL; i++) {
    const p = createPulseSprite(i === 0 ? 0.052 : 0.038);
    pulsePool.push(p);
    root.add(p);
  }
  const pulse = pulsePool[0]!;

  function resetGlow() {
    pathways.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mat = obj.material;
      if (!(mat instanceof THREE.MeshStandardMaterial)) return;
      const base = Number(obj.userData.baseEmissive ?? 0.12);
      let intensity = base;
      if (obj.userData.hovered) intensity = Math.max(intensity, 1.15);
      mat.emissiveIntensity = intensity;
      if (obj.userData.segmentId === "accessory" || obj.userData.segmentId === "accessoryR") mat.opacity = 0.55;
      if (obj.userData.segmentId === "flutter") mat.opacity = 0.45;
      if (obj.userData.segmentId === "avnrtSlow" || obj.userData.segmentId === "avnrtFast") {
        mat.color.setHex(0x9aa4ae);
        mat.emissive.setHex(0x3a4550);
        mat.opacity = 0.55;
        obj.userData.avnrtState = "rest";
      }
    });
  }

  /**
   * Light segments that are conducting now, and keep a softer afterglow
   * through their refractory period until they can activate again.
   */
  /**
   * Drive pathway emissive glow. Ventricular tracts only light during QRS/ST/T
   * (or when EKG explicitly lists them) so atrial marks can't leave the ventricles lit.
   */
  function setSegmentActive(opts: {
    active: SegmentId[];
    tCycle: number;
    finding?: string;
    mark?: string;
    cycleSec?: number;
    branches?: import("./pathwayTiming").BranchWindow[];
    intensity?: number;
    /** Blocked tracts stay dim — never peak-light from EKG active set */
    lesionIds?: SegmentId[];
    /**
     * Passive myocardial capture of blocked HPS (0–1). After the intact side
     * finishes, tubes become less transparent without carrying the impulse ball.
     */
    passiveEngage?: { left: number; right: number; laf: number; lpf: number };
  }) {
    const peak = opts.intensity ?? 0.95;
    const branches =
      opts.branches ??
      scaleIfNsrPaper(opts.finding, branchesForFinding(opts.finding), opts.cycleSec ?? 0.86);
    const ekgActive = new Set(opts.active);
    const lesions = new Set(opts.lesionIds ?? []);
    const engage = opts.passiveEngage ?? { left: 0, right: 0, laf: 0, lpf: 0 };
    const mark = opts.mark ?? "TP";
    const ventPhase = mark === "QRS" || mark === "ST" || mark === "T";
    const scheduledWholeSegment = new Set<SegmentId>();
    const scheduledCurves = new Set<string>();
    for (const branch of branches) {
      if (branch.curveIndex == null) scheduledWholeSegment.add(branch.id);
      else scheduledCurves.add(`${branch.id}:${branch.curveIndex}`);
    }

    const passiveFor = (id: SegmentId, ci?: number): number => {
      if (id === "rbb" || id === "purkinjeR") return engage.right;
      if (id === "lbb") return engage.left;
      if (id === "lbba") return Math.max(engage.laf, engage.left);
      if (id === "lbbp") return Math.max(engage.lpf, engage.left);
      if (id === "purkinjeL") {
        const fan = ci != null ? curveLayout.lvFan(ci) : null;
        if (fan === "laf") return Math.max(engage.laf, engage.left);
        if (fan === "lpf") return Math.max(engage.lpf, engage.left);
        return Math.max(engage.left, engage.laf, engage.lpf);
      }
      return 0;
    };

    const applyPassiveBlock = (mat: THREE.MeshStandardMaterial, id: SegmentId, amount: number) => {
      // Dimmed “no anterograde” look — still readable, then fills in as myocardium engages
      const a = Math.min(1, Math.max(0, amount));
      const tint = SEGMENT_COLORS[id] ?? 0x889098;
      // Capped well below an intact tract so a blocked one never reads as conducting.
      mat.color.setHex(0x3a4048).lerp(new THREE.Color(tint), 0.2 + 0.25 * a);
      mat.emissive.setHex(0x1a1218).lerp(new THREE.Color(tint), 0.2 * a);
      mat.emissiveIntensity = 0.06 + 0.14 * a;
      mat.opacity = 0.45 + 0.2 * a;
      mat.transparent = true;
    };

    const restoreTractAppearance = (
      mat: THREE.MeshStandardMaterial,
      id: SegmentId,
      obj: THREE.Mesh,
    ) => {
      if (id === "accessory" || id === "accessoryR") {
        mat.opacity = 0.55;
        mat.transparent = true;
        return;
      }
      if (id === "flutter") {
        mat.opacity = 0.45;
        mat.transparent = true;
        return;
      }
      if (id === "avnrtSlow" || id === "avnrtFast") {
        // Handled in the AVNRT branch below
        return;
      }
      const col = SEGMENT_COLORS[id] ?? 0xffffff;
      mat.color.setHex(col);
      mat.emissive.setHex(col);
      mat.emissiveIntensity = Number(obj.userData.baseEmissive ?? 0.12);
      mat.opacity = 0.95;
      mat.transparent = true;
    };

    pathways.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mat = obj.material;
      if (!(mat instanceof THREE.MeshStandardMaterial)) return;

      const id = obj.userData.segmentId as SegmentId | undefined;
      if (!id) return;

      const ci =
        typeof obj.userData.curveIndex === "number" ? obj.userData.curveIndex : undefined;

      // Lesioned fascicles/bundles — quenched until myocardium engages them mildly
      if (lesions.has(id) || obj.userData.lesioned) {
        applyPassiveBlock(mat, id, ventPhase ? passiveFor(id, ci) : 0);
        return;
      }

      // Distal Purkinje of a blocked fascicle stays dark even though segment id ≠ fascicle
      if (id === "purkinjeL" && ci != null && purkinjeLBlockedByFascicle(ci, lesions, curveLayout)) {
        applyPassiveBlock(mat, id, ventPhase ? passiveFor(id, ci) : 0);
        return;
      }

      const base = Number(obj.userData.baseEmissive ?? 0.12);
      let glow = refractoryGlow(
        opts.tCycle,
        branches,
        id,
        ci,
        lesions,
        opts.cycleSec ?? 0.86,
        curveLayout,
      );
      if (
        opts.finding === "pvc" &&
        (mark === "ST" || mark === "T") &&
        (id === "sa" || id === "internodal" || id === "myocardiumA")
      ) {
        glow = 0;
      }

      // AFib: SA node is not the pacemaker — keep it visually quenched
      if (id === "sa") {
        if (opts.finding === "afib") {
          mat.emissiveIntensity = 0.03;
          mat.opacity = 0.32;
          mat.transparent = true;
          return;
        }
      }

      // Intact tracts: always restore solid appearance (clears leftover passive-block opacity)
      if (id !== "avnrtSlow" && id !== "avnrtFast") {
        restoreTractAppearance(mat, id, obj);
      }

      // Schedule alone must not light ventricles during atrial / idle marks
      if (isVentricularSeg(id) && !ventPhase && !ekgActive.has(id)) glow = 0;
      // SA is a landmark — only glow when EKG explicitly lists it (not refractory tail)
      if (id === "sa" && !ekgActive.has(id)) glow = 0;
      // Atrial tracts only glow during P / PR (SA refractory is brief)
      if (isAtrialSeg(id) && id !== "sa" && mark !== "P" && mark !== "PR" && !ekgActive.has(id)) glow = 0;
      if (id === "av" && mark !== "PR" && mark !== "QRS" && !ekgActive.has(id)) glow = 0;
      if (id === "his" && mark !== "PR" && mark !== "QRS" && !ekgActive.has(id)) glow = 0;

      // EKG active must not force peak before the causal handoff window opens
      const curveOnSchedule =
        scheduledWholeSegment.has(id) ||
        (ci != null && scheduledCurves.has(`${id}:${ci}`));
      const ekgLights = ekgActive.has(id) && curveOnSchedule && glow >= 0.95;

      let intensity = base;
      if (glow >= 0.95 || ekgLights) {
        intensity = peak;
      } else if (glow > 0) {
        intensity = base + (0.48 - base) * (glow / 0.55);
      }

      if (id === "accessory" || id === "accessoryR") {
        mat.opacity = glow > 0 || ekgLights ? 0.95 : 0.55;
      }
      if (id === "flutter") {
        mat.opacity = glow > 0 || ekgLights ? 0.7 : 0.45;
      }
      if ((id === "avnrtSlow" || id === "avnrtFast") && !obj.userData.isJunctionWedge) {
        // Conducting vs refractory (inhibited) vs resting — pulse the limb itself
        if (glow >= 0.95 || ekgLights) {
          // Active AVNRT limb follows the AV-node orange teaching color.
          mat.color.setHex(SEGMENT_COLORS.av);
          mat.emissive.setHex(SEGMENT_COLORS.av);
          mat.opacity = 0.95;
          intensity = peak;
          obj.userData.avnrtState = "conducting";
        } else if (glow > 0) {
          const pulse = 0.5 + 0.5 * Math.sin(opts.tCycle * Math.PI * 1.6);
          mat.color.setHex(0x7f8993);
          mat.emissive.setHex(0x3a4550);
          mat.opacity = 0.55 + 0.4 * pulse;
          intensity = 0.18 + 0.3 * pulse;
          obj.userData.avnrtState = "refractory";
        } else {
          mat.color.setHex(0x9aa4ae);
          mat.emissive.setHex(0x3a4550);
          mat.opacity = 0.55;
          obj.userData.avnrtState = "rest";
        }
      }
      if (obj.userData.hovered) intensity = Math.max(intensity, 1.15);
      mat.emissiveIntensity = intensity;
    });
  }

  function pointOnSegment(id: SegmentId, u: number, curveIndex = 0): THREE.Vector3 | null {
    const curves = curvesBySegment.get(id);
    if (!curves?.length) {
      if (id === "sa") return new THREE.Vector3(...saPt);
      if (id === "av") return new THREE.Vector3(...avPt);
      return null;
    }
    const curve = curves[Math.min(curveIndex, curves.length - 1)]!;
    return curve.getPointAt(THREE.MathUtils.clamp(u, 0, 1), new THREE.Vector3());
  }

  function travelOnSegment(
    id: SegmentId,
    u: number,
    uEnd: number,
    curveIndex = 0,
  ): THREE.Vector3 | null {
    const curves = curvesBySegment.get(id);
    if (!curves?.length) {
      if (id === "sa") return new THREE.Vector3(0.4, -0.5, -0.2).normalize();
      if (id === "av") return new THREE.Vector3(0.1, -0.9, 0.1).normalize();
      return null;
    }
    const curve = curves[Math.min(curveIndex, curves.length - 1)]!;
    return travelDirAt(curve, u, uEnd);
  }

  /**
   * Impulse fronts for every branch window active at tCycle, with travel direction
   * (respects reverse / u0–u1 so CW flutter and retrograde tracts point correctly).
   */
  function getActiveFronts(opts: {
    tCycle: number;
    finding?: string;
    mark?: string;
    active?: SegmentId[];
    cycleSec?: number;
    branches?: import("./pathwayTiming").BranchWindow[];
    lesionIds?: SegmentId[];
  }): import("./pathwayTiming").ActiveFront[] {
    const t = ((opts.tCycle % 1) + 1) % 1;
    const branches =
      opts.branches ??
      scaleIfNsrPaper(opts.finding, branchesForFinding(opts.finding), opts.cycleSec ?? 0.86);
    const lesions = new Set(opts.lesionIds ?? []);
    const mark = opts.mark ?? "TP";
    const ventPhase = mark === "QRS" || mark === "ST" || mark === "T";
    const finding = opts.finding ?? "";
    const holdScale = Math.min(1, 0.86 / Math.max(0.25, opts.cycleSec ?? 0.86));
    const reentryFinding =
      finding.startsWith("avrt") ||
      finding === "avnrtTypical" ||
      finding === "avnrtAtypical" ||
      finding === "avnrt";
    // AVRT ortho marks Kent echo as "P" while Purkinje tip is still finishing —
    // keep ventricular balls visible through the whole reentry loop (not only QRS/ST/T).
    const allowVentBalls = ventPhase || (reentryFinding && mark !== "TP");
    const isAfib = finding === "afib";
    const ballGate = {
      mark,
      active: opts.active ?? [],
      finding,
      allowVentBalls,
      reentryFinding,
    };
    const out: import("./pathwayTiming").ActiveFront[] = [];
    const winMemo = new Map<string, CurveWin | null>();

    // Prefer the newest live window per (segment, curve, direction, schedule start)
    // so overlapping wavelets each finish — a later limb must not erase an earlier one.
    const best = new Map<
      string,
      {
        b: import("./pathwayTiming").BranchWindow;
        progress: number;
        u: number;
        tipHold: boolean;
      }
    >();

    for (const b of branches) {
      if (lesions.has(b.id)) continue;
      if (
        finding === "pvc" &&
        (mark === "ST" || mark === "T") &&
        (b.id === "sa" || b.id === "internodal" || b.id === "myocardiumA")
      ) {
        continue;
      }
      // Hold at the distal tip long enough that the next wavefront can start
      // behind without making this one vanish mid-tract.
      const tipHold = impulseTipHoldFrac(b.id);
      // AFib: atrial fronts stay live on TP; ventricles only during QRS/ST/T (or reentry)
      if (!allowVentBalls && isVentricularSeg(b.id) && !(b.id === "his" && mark === "PR" && (opts.active ?? []).includes("his"))) continue;
      if (!impulseBallVisible({ id: b.id, ...ballGate })) continue;
      // AVRT/AVNRT: EKG often labels the atrial echo as TP after T — do not kill the
      // still-traveling Kent / dual-pathway fronts the instant that mark flips.
      if (!isAfib && mark === "TP") {
        if (!reentryFinding) continue;
        const keepReentry =
          b.id === "accessory" ||
          b.id === "accessoryR" ||
          b.id === "avnrtSlow" ||
          b.id === "avnrtFast" ||
          b.id === "av" ||
          b.id === "his" ||
          b.id === "internodal" ||
          b.id === "sa" ||
          b.id === "myocardiumA";
        if (!keepReentry) continue;
      }
      const curves = curvesBySegment.get(b.id);
      const curveIndices =
        b.curveIndex != null
          ? [b.curveIndex]
          : curves?.length
            ? curves.map((_, i) => i)
            : b.id === "sa" || b.id === "av"
              ? [0]
              : [];

      for (const ci of curveIndices) {
        if (b.id === "purkinjeL" && purkinjeLBlockedByFascicle(ci, lesions, curveLayout)) {
          continue;
        }
        if (hasDedicatedCurve(branches, b, ci)) continue;
        const win = curveImpulseWindow(b, ci, branches, lesions, winMemo);
        if (!win) continue;
        const scaledTipHold = tipHoldFor(b, ci, win, tipHold, holdScale);
        if (t < win.t0 || t > win.t1 + scaledTipHold) continue;
        const span = Math.max(1e-4, win.t1 - win.t0);
        const progress = Math.min(1, Math.max(0, (t - win.t0) / span));
        const uStart = b.u0 ?? (b.reverse ? 1 : 0);
        const uEnd = b.u1 ?? (b.reverse ? 0 : 1);
        const u = uStart + (uEnd - uStart) * Math.min(1, progress);
        const holding = scaledTipHold > 0 && t > win.t1;
        // Unique per schedule limb so concurrent AVNRT/AVRT wavelets all finish
        const key = `${b.id}:${ci}:${b.reverse ? "r" : "a"}:${b.t0.toFixed(3)}`;
        const prev = best.get(key);
        const score = (holding ? 1 : 2) + progress;
        const prevScore = prev ? (prev.tipHold ? 1 : 2) + prev.progress : -1;
        if (score >= prevScore) {
          best.set(key, {
            b: { ...b, t0: win.t0, t1: win.t1 },
            progress: holding ? 1 : progress,
            u: holding ? uEnd : u,
            tipHold: holding,
          });
        }
      }
    }

    for (const [key, slot] of best) {
      const ci = Number(key.split(":")[1] ?? 0);
      const { b, progress, tipHold: holding } = slot;
      const uEnd = b.u1 ?? (b.reverse ? 0 : 1);
      // Prefer the bead that is already on screen so the field crest sits on the
      // same circle the user sees (schedule u alone runs ahead of the lerped ball).
      const shown = impulseDisplay.get(key);
      const u = shown ? shown.u : slot.u;
      const pt = shown?.pos.clone() ?? pointOnSegment(b.id, u, ci);
      const dir = travelOnSegment(b.id, u, uEnd, ci);
      if (!pt || !dir || dir.lengthSq() < 1e-10) continue;
      const gauge = radiusByCurve.get(`${b.id}:${ci}`);
      const radius = gauge
        ? radiusAlong(gauge.start, gauge.end, u, gauge.ease)
        : b.id === "sa"
          ? 0.05
          : b.id === "av"
            ? 0.04
            : 0.012;
      out.push({
        id: b.id,
        pos: [pt.x, pt.y, pt.z],
        dir: [dir.x, dir.y, dir.z],
        color: SEGMENT_COLORS[b.id],
        progress,
        reverse: !!b.reverse || uEnd < (b.u0 ?? 0),
        curveIndex: ci,
        tipHold: holding,
        radius,
      });
    }
    return out;
  }

  function getPathwayProbes(): PathwayProbePoint[] {
    const branches = branchesForFinding("nsr");
    const timing = new Map<SegmentId, { t0: number; t1: number }>();
    for (const b of branches) {
      const prev = timing.get(b.id);
      if (!prev) timing.set(b.id, { t0: b.t0, t1: b.t1 });
      else timing.set(b.id, { t0: Math.min(prev.t0, b.t0), t1: Math.max(prev.t1, b.t1) });
    }

    const probes: PathwayProbePoint[] = [];
    const samplesPerCurve = 24;
    const segCurveCount = new Map<SegmentId, number>();

    for (const entry of curveEntries) {
      const ci = segCurveCount.get(entry.id) ?? 0;
      segCurveCount.set(entry.id, ci + 1);
      const win = timing.get(entry.id) ?? { t0: 0.3, t1: 0.5 };
      for (let i = 0; i <= samplesPerCurve; i++) {
        const u = i / samplesPerCurve;
        const pos = entry.curve.getPointAt(u);
        const tan = travelDirAt(entry.curve, u, 1);
        probes.push({
          pos: [pos.x, pos.y, pos.z],
          tangent: [tan.x, tan.y, tan.z],
          segmentId: entry.id,
          color: entry.color,
          pathU: u,
          enterT: win.t0,
          exitT: win.t1,
          curveIndex: ci,
        });
      }
    }

    // Node anchors
    probes.push({
      pos: [...saPt],
      tangent: [0.4, -0.5, -0.2],
      segmentId: "sa",
      color: SEGMENT_COLORS.sa,
      pathU: 0,
      enterT: 0.05,
      exitT: 0.09,
    });
    probes.push({
      pos: [...avPt],
      tangent: [0.1, -0.9, 0.1],
      segmentId: "av",
      color: SEGMENT_COLORS.av,
      pathU: 0.5,
      enterT: 0.17,
      exitT: 0.28,
    });

    return probes;
  }

  /** Smooth ball positions — keyed by schedule limb so concurrent waves finish independently. */
  const impulseDisplay = new Map<
    string,
    { pos: THREE.Vector3; u: number; uEnd: number; id: SegmentId; curveIndex: number; color: number }
  >();

  function updateImpulse(opts: {
    tCycle: number;
    active: SegmentId[];
    finding?: string;
    mark?: string;
    cycleSec?: number;
    branches?: import("./pathwayTiming").BranchWindow[];
    lesionIds?: SegmentId[];
  }) {
    const t = ((opts.tCycle % 1) + 1) % 1;
    const branches =
      opts.branches ??
      scaleIfNsrPaper(opts.finding, branchesForFinding(opts.finding), opts.cycleSec ?? 0.86);
    const lesions = new Set(opts.lesionIds ?? []);
    const activeSet = new Set(opts.active);
    const mark = opts.mark ?? "TP";
    const ventPhase = mark === "QRS" || mark === "ST" || mark === "T";
    const finding = opts.finding ?? "";
    const holdScale = Math.min(1, 0.86 / Math.max(0.25, opts.cycleSec ?? 0.86));
    const reentryFinding =
      finding.startsWith("avrt") ||
      finding === "avnrtTypical" ||
      finding === "avnrtAtypical" ||
      finding === "avnrt";
    const allowVentBalls = ventPhase || (reentryFinding && mark !== "TP");
    const ballGate = {
      mark,
      active: opts.active,
      finding,
      allowVentBalls,
      reentryFinding,
    };
    const winMemo = new Map<string, CurveWin | null>();

    type Desired = {
      key: string;
      id: SegmentId;
      curveIndex: number;
      u: number;
      uEnd: number;
      color: number;
      priority: number;
    };
    const desired: Desired[] = [];

    const ballPriority = (id: SegmentId, ci: number, holding: boolean): number => {
      // Lower = drawn first (kept when pool is full). Finishing beads stay visible
      // so a tip-hold is not the first thing dropped from a crowded pool.
      if (id === "accessory" || id === "accessoryR") return 0;
      if (id === "avnrtSlow" || id === "avnrtFast") return 1;
      if (id === "av" || id === "his") return 2;
      if (id === "lbba" || id === "lbbp" || id === "lbb" || id === "rbb") return holding ? 2 : 3;
      if (id === "purkinjeL" && ci === curveLayout.kentPurk.accessory) return 3;
      if (id === "purkinjeR" && ci === curveLayout.kentPurk.accessoryR) return 3;
      if (id === "purkinjeL" || id === "purkinjeR") return holding ? 4 : 5;
      return 6;
    };

    for (const b of branches) {
      if (lesions.has(b.id)) continue;
      if (
        finding === "pvc" &&
        (mark === "ST" || mark === "T") &&
        (b.id === "sa" || b.id === "internodal" || b.id === "myocardiumA")
      ) {
        continue;
      }
      if (!allowVentBalls && isVentricularSeg(b.id) && !(b.id === "his" && mark === "PR" && (opts.active ?? []).includes("his"))) continue;
      if (!impulseBallVisible({ id: b.id, ...ballGate })) continue;
      const curves = curvesBySegment.get(b.id);
      const tipHold = impulseTipHoldFrac(b.id);

      const pushFront = (ci: number, win: { t0: number; t1: number; hasChildren?: boolean }) => {
        const scaledTipHold = tipHoldFor(b, ci, win, tipHold, holdScale);
        if (t < win.t0 || t > win.t1 + scaledTipHold) return;
        if (b.id === "purkinjeL" && purkinjeLBlockedByFascicle(ci, lesions, curveLayout)) {
          return;
        }
        const span = Math.max(1e-4, win.t1 - win.t0);
        const uRaw = Math.min(1, Math.max(0, (t - win.t0) / span));
        const uStart = b.u0 ?? (b.reverse ? 1 : 0);
        const uEnd = b.u1 ?? (b.reverse ? 0 : 1);
        const u = uStart + (uEnd - uStart) * uRaw;
        const holding = scaledTipHold > 0 && t > win.t1;
        desired.push({
          key: `${b.id}:${ci}:${b.reverse ? "r" : "a"}:${b.t0.toFixed(3)}`,
          id: b.id,
          curveIndex: ci,
          u,
          uEnd,
          color:
            b.id === "avnrtSlow" || b.id === "avnrtFast"
              ? SEGMENT_COLORS.av
              : SEGMENT_COLORS[b.id],
          priority: ballPriority(b.id, ci, holding),
        });
      };

      if (!curves?.length) {
        if (b.id === "sa" || b.id === "av") {
          const win = effectiveImpulseWindow(b, branches, lesions, 0, undefined, curveLayout);
          if (win) pushFront(0, win);
        }
        continue;
      }

      if (b.curveIndex != null) {
        const win = curveImpulseWindow(b, b.curveIndex, branches, lesions, winMemo);
        if (win) pushFront(b.curveIndex, win);
      } else {
        for (let ci = 0; ci < curves.length; ci++) {
          if (hasDedicatedCurve(branches, b, ci)) continue;
          const win = curveImpulseWindow(b, ci, branches, lesions, winMemo);
          if (win) pushFront(ci, win);
        }
      }
    }

    desired.sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key));

    const activeKeys = new Set(desired.map((d) => d.key));
    // Keep the bead on the schedule. Soft follow made the field (schedule LAT +
    // fronts) crest ahead of the circle on the fibre.
    for (const f of desired) {
      const target = pointOnSegment(f.id, f.u, f.curveIndex);
      let st = impulseDisplay.get(f.key);
      if (!st) {
        const pos =
          target?.clone() ??
          (f.id === "sa"
            ? new THREE.Vector3(...saPt)
            : f.id === "av"
              ? new THREE.Vector3(...avPt)
              : new THREE.Vector3());
        st = { pos, u: f.u, uEnd: f.uEnd, id: f.id, curveIndex: f.curveIndex, color: f.color };
        impulseDisplay.set(f.key, st);
      } else {
        st.u = f.u;
        st.uEnd = f.uEnd;
        st.color = f.color;
        if (target) st.pos.copy(target);
      }
    }

    // Beads that lost their window still coast to the tip instead of vanishing mid-fibre.
    // His–Purkinje fibres are timed to hand off at the split, so they never coast.
    for (const key of [...impulseDisplay.keys()]) {
      if (activeKeys.has(key)) continue;
      const st = impulseDisplay.get(key)!;
      // Coast toward this limb's own end — retrograde limbs finish at u = 0.
      const toEnd = st.uEnd - st.u;
      if (Math.abs(toEnd) > 0.02 && !hpsTree.has(hpsKey(st.id, st.curveIndex))) {
        st.u += Math.sign(toEnd) * Math.min(0.12, Math.abs(toEnd));
        const tip = pointOnSegment(st.id, st.u, st.curveIndex);
        if (tip) st.pos.copy(tip);
        desired.push({
          key,
          id: st.id,
          curveIndex: st.curveIndex,
          u: st.u,
          uEnd: st.uEnd,
          color: st.color,
          priority: ballPriority(st.id, st.curveIndex, true),
        });
        activeKeys.add(key);
      } else {
        impulseDisplay.delete(key);
      }
    }
    desired.sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key));

    for (const p of pulsePool) p.visible = false;

    if (!desired.length) {
      if (activeSet.has("av")) {
        pulse.visible = true;
        pulse.position.set(...avPt);
        if (pulse.material instanceof THREE.MeshBasicMaterial) {
          pulse.material.color.setHex(SEGMENT_COLORS.av);
        }
      }
      return;
    }

    // Render in priority order so Kent / left tip are never crowded out
    let i = 0;
    for (const f of desired) {
      if (i >= pulsePool.length) break;
      const st = impulseDisplay.get(f.key);
      if (!st) continue;
      const mesh = pulsePool[i]!;
      mesh.visible = true;
      mesh.position.copy(st.pos);
      mesh.scale.setScalar(f.priority <= 3 ? 1.2 : 0.9);
      if (mesh.material instanceof THREE.MeshBasicMaterial) {
        // Brighter core than the fibre so the bead reads on a same-colour field crest.
        mesh.material.color
          .setHex(f.id === "flutter" ? 0xe8f0f4 : f.color)
          .lerp(BEAD_CORE, 0.45);
        mesh.material.opacity = 1;
      }
      i++;
    }
  }

  function setSegmentVisibility(id: SegmentId, visible: boolean) {
    segmentVis[id] = visible;
    pathways.traverse((obj) => {
      if (obj.userData.isJunction || obj.userData.isJunctionWedge || obj.userData.isAvHalo) return;
      if (obj.userData.segmentId === id) obj.visible = visible;
    });
    for (const j of junctions) {
      const ids = (j.userData.segmentIds as SegmentId[]) ?? [];
      const kentLeft = ids.includes("accessory");
      const kentRight = ids.includes("accessoryR");
      // Kent tip beads include Purkinje wedges — hide the whole bead unless that Kent is on
      if (kentLeft || kentRight) {
        const kentOn =
          (kentLeft && !!segmentVis.accessory) || (kentRight && !!segmentVis.accessoryR);
        j.visible = kentOn;
        for (const child of j.children) {
          if (child instanceof THREE.Mesh && child.userData.isJunctionWedge) {
            child.visible = kentOn && !!segmentVis[child.userData.segmentId as SegmentId];
          }
        }
        continue;
      }

      const live: THREE.Mesh[] = [];
      for (const child of j.children) {
        if (!(child instanceof THREE.Mesh) || !child.userData.isJunctionWedge) continue;
        const on = !!segmentVis[child.userData.segmentId as SegmentId];
        child.visible = on;
        if (on) live.push(child);
      }
      j.visible = live.length > 0;
      // One live branch → full bead; several → pie wedges of each color
      for (const m of live) {
        const geo = live.length === 1 ? m.userData.fullGeo : m.userData.sliceGeo;
        if (geo && m.geometry !== geo) m.geometry = geo;
      }
    }
  }

  function setAccessoryVisible(visible: boolean, side: "left" | "right" | "both" = "both") {
    if (side === "left" || side === "both") setSegmentVisibility("accessory", visible);
    if (side === "right" || side === "both") setSegmentVisibility("accessoryR", visible);
  }

  function setAvNodeEmphasis(emphasized: boolean) {
    // Core AV stays solid; translucent halo + grey wraps appear for AVNRT
    avHalo.visible = emphasized;
    if (avNode.material instanceof THREE.MeshStandardMaterial) {
      avNode.material.opacity = 0.95;
      avNode.material.transparent = true;
      avNode.material.depthWrite = true;
    }
  }

  resetGlow();
  for (const g of SEGMENT_META) {
    setSegmentVisibility(g.id, g.defaultOn);
  }
  setAccessoryVisible(false);
  setSegmentVisibility("flutter", false);
  setSegmentVisibility("avnrtSlow", false);
  setSegmentVisibility("avnrtFast", false);
  setAvNodeEmphasis(false);

  // Wrap pathways snugly, then center the whole conduction root
  fitHeartShellToPathways(heartShell, pathways);
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const center = box.getCenter(new THREE.Vector3());
  root.position.sub(center);

  function getLandmarkWorld(id: "sa" | "av"): THREE.Vector3 {
    const local = new THREE.Vector3(...(id === "av" ? avPt : saPt));
    root.updateMatrixWorld(true);
    return root.localToWorld(local);
  }

  return {
    root,
    heartShell,
    pulse,
    setSegmentActive,
    updateImpulse,
    getPathwayProbes,
    getLandmarkWorld,
    getActiveFronts,
    setSegmentVisibility,
    setAccessoryVisible,
    setAvNodeEmphasis,
    setBlockSite,
    setBranchBlocks,
    updateBlockSitePulse,
    resetGlow,
    layout,
    getCurveLayout: () => curveLayout,
    kentVentTip,
  };
}
