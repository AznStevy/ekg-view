import { LIMB_ELECTRODES, PRECORDIAL_ELECTRODES } from "./leadPositions";

export type LeadId =
  | "I"
  | "II"
  | "III"
  | "aVR"
  | "aVL"
  | "aVF"
  | "V1"
  | "V2"
  | "V3"
  | "V4"
  | "V5"
  | "V6";

const LEADS: LeadId[] = ["I", "II", "III", "aVR", "aVL", "aVF", "V1", "V2", "V3", "V4", "V5", "V6"];

/**
 * Cardiac vector → 12-lead voltages (teaching-scale dipole).
 *
 * Coordinates (patient):
 *   +X  left  (Lead I positive)
 *   +Y  inferior (aVF positive)
 *   +Z  anterior
 *
 * Frontal leads use the hexaxial system. Precordials are Wilson-like
 * projections in the horizontal plane (X–Z).
 */

export type CardiacVector = {
  x: number;
  y: number;
  /** Anterior (+) / posterior (−). Default 0. */
  z?: number;
};

const DEG = Math.PI / 180;

/** Hexaxial angles (degrees): cos→X, sin→Y */
export const FRONTAL_LEAD_ANGLE_DEG: Record<
  "I" | "II" | "III" | "aVR" | "aVL" | "aVF",
  number
> = {
  I: 0,
  II: 60,
  III: 120,
  aVR: -150,
  aVL: -30,
  aVF: 90,
};

/**
 * Precordial angles in the horizontal plane from +X (left) toward +Z (anterior).
 * V1 right parasternal → V6 left midaxillary.
 */
export const PRECORDIAL_ANGLE_DEG: Record<"V1" | "V2" | "V3" | "V4" | "V5" | "V6", number> = {
  V1: 120,
  V2: 95,
  V3: 75,
  V4: 60,
  V5: 30,
  V6: 0,
};

function emptyLeads(): Record<LeadId, number> {
  return {
    I: 0,
    II: 0,
    III: 0,
    aVR: 0,
    aVL: 0,
    aVF: 0,
    V1: 0,
    V2: 0,
    V3: 0,
    V4: 0,
    V5: 0,
    V6: 0,
  };
}

/** Unit frontal projection: V · leadAxis */
export function frontalLeadGain(lead: keyof typeof FRONTAL_LEAD_ANGLE_DEG, v: CardiacVector): number {
  const a = FRONTAL_LEAD_ANGLE_DEG[lead] * DEG;
  return v.x * Math.cos(a) + v.y * Math.sin(a);
}

/** Horizontal precordial projection: mostly X–Z, slight inferior bleed */
export function precordialLeadGain(lead: keyof typeof PRECORDIAL_ANGLE_DEG, v: CardiacVector): number {
  const a = PRECORDIAL_ANGLE_DEG[lead] * DEG;
  const z = v.z ?? 0;
  return v.x * Math.cos(a) + z * Math.sin(a) + v.y * 0.12;
}

/** Instantaneous cardiac vector → consistent 12-lead voltages (amp scales the vector). */
export function projectCardiacVector(amp: number, v: CardiacVector): Record<LeadId, number> {
  const out = emptyLeads();
  const vec = { x: v.x * amp, y: v.y * amp, z: (v.z ?? 0) * amp };
  out.I = frontalLeadGain("I", vec);
  out.II = frontalLeadGain("II", vec);
  out.III = frontalLeadGain("III", vec);
  out.aVR = frontalLeadGain("aVR", vec);
  out.aVL = frontalLeadGain("aVL", vec);
  out.aVF = frontalLeadGain("aVF", vec);
  out.V1 = precordialLeadGain("V1", vec);
  out.V2 = precordialLeadGain("V2", vec);
  out.V3 = precordialLeadGain("V3", vec);
  out.V4 = precordialLeadGain("V4", vec);
  out.V5 = precordialLeadGain("V5", vec);
  out.V6 = precordialLeadGain("V6", vec);
  return out;
}

/** Build a unit-ish vector from frontal axis (°) and optional anterior fraction. */
export function vectorFromAxis(frontalDeg: number, anterior = 0.25): CardiacVector {
  const a = frontalDeg * DEG;
  return { x: Math.cos(a), y: Math.sin(a), z: anterior };
}

/**
 * Least-squares fit of (x, y) from any provided limb-lead hint weights,
 * then (z) from precordial hints — so artistic tables become a real dipole.
 */
export function fitCardiacVector(hints: Partial<Record<LeadId, number>>): CardiacVector {
  // Frontal: each lead ≈ x cos θ + y sin θ
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  let sxb = 0;
  let syb = 0;
  let nF = 0;
  (Object.keys(FRONTAL_LEAD_ANGLE_DEG) as (keyof typeof FRONTAL_LEAD_ANGLE_DEG)[]).forEach((lead) => {
    const b = hints[lead];
    if (b == null || !Number.isFinite(b)) return;
    const a = FRONTAL_LEAD_ANGLE_DEG[lead] * DEG;
    const cx = Math.cos(a);
    const cy = Math.sin(a);
    sxx += cx * cx;
    sxy += cx * cy;
    syy += cy * cy;
    sxb += cx * b;
    syb += cy * b;
    nF++;
  });

  let x = 0;
  let y = 0;
  if (nF >= 1) {
    const det = sxx * syy - sxy * sxy;
    if (Math.abs(det) > 1e-8) {
      // Solve [sxx sxy; sxy syy][x;y] = [sxb; syb]
      x = (sxb * syy - syb * sxy) / det;
      y = (syb * sxx - sxb * sxy) / det;
    } else if (hints.I != null) {
      x = hints.I;
      y = hints.aVF ?? hints.II ?? 0;
    } else {
      x = hints.II ?? 0;
      y = hints.aVF ?? 0;
    }
  }

  // Precordial: V ≈ x cos θ + z sin θ (+ small y) → solve z
  let szz = 0;
  let szr = 0;
  let nP = 0;
  (Object.keys(PRECORDIAL_ANGLE_DEG) as (keyof typeof PRECORDIAL_ANGLE_DEG)[]).forEach((lead) => {
    const b = hints[lead];
    if (b == null || !Number.isFinite(b)) return;
    const a = PRECORDIAL_ANGLE_DEG[lead] * DEG;
    const cz = Math.sin(a);
    if (Math.abs(cz) < 0.08) return;
    const residual = b - x * Math.cos(a) - y * 0.12;
    szz += cz * cz;
    szr += cz * residual;
    nP++;
  });
  const z = nP && szz > 1e-8 ? szr / szz : 0.2 * Math.hypot(x, y);

  return { x, y, z };
}

function unit3(x: number, y: number, z: number): [number, number, number] {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

function det3(
  a00: number, a01: number, a02: number,
  a10: number, a11: number, a12: number,
  a20: number, a21: number, a22: number,
): number {
  return a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
}

/**
 * Dipole in the heart frame (+X left, +Y superior, +Z anterior) that best
 * matches the strip for the electrodes drawn around the heart.
 * Limb axes run from the negative electrode to the positive one. Each
 * precordial axis runs from the heart center to that chest electrode.
 */
export function fitModelDipoleToLeads(
  hints: Partial<Record<LeadId, number>>,
): { x: number; y: number; z: number } | null {
  const at = (id: string) =>
    [...LIMB_ELECTRODES, ...PRECORDIAL_ELECTRODES].find((e) => e.id === id)!.pos;
  const ra = at("RA");
  const la = at("LA");
  const ll = at("LL");
  const between = (pos: [number, number, number], neg: [number, number, number]) =>
    unit3(pos[0] - neg[0], pos[1] - neg[1], pos[2] - neg[2]);
  const mid = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [
    (a[0] + b[0]) / 2,
    (a[1] + b[1]) / 2,
    (a[2] + b[2]) / 2,
  ];
  const axes: Partial<Record<LeadId, [number, number, number]>> = {
    I: between(la, ra),
    II: between(ll, ra),
    III: between(ll, la),
    aVR: between(ra, mid(la, ll)),
    aVL: between(la, mid(ra, ll)),
    aVF: between(ll, mid(ra, la)),
  };
  for (const id of ["V1", "V2", "V3", "V4", "V5", "V6"] as const) {
    const p = at(id);
    axes[id] = unit3(p[0], p[1], p[2]);
  }

  const A = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  const rhs = [0, 0, 0];
  let n = 0;
  for (const lead of Object.keys(axes) as LeadId[]) {
    const axis = axes[lead];
    const b = hints[lead];
    if (!axis || b == null || !Number.isFinite(b)) continue;
    const [ax, ay, az] = axis;
    A[0] += ax * ax; A[1] += ax * ay; A[2] += ax * az;
    A[3] += ay * ax; A[4] += ay * ay; A[5] += ay * az;
    A[6] += az * ax; A[7] += az * ay; A[8] += az * az;
    rhs[0] += ax * b; rhs[1] += ay * b; rhs[2] += az * b;
    n++;
  }
  if (n < 3) return null;
  const d = det3(A[0]!, A[1]!, A[2]!, A[3]!, A[4]!, A[5]!, A[6]!, A[7]!, A[8]!);
  if (Math.abs(d) < 1e-8) return null;
  // +Y here is the model axis (superior). Callers that use the inferior lead
  // frame must negate it; this function stays in the heart frame.
  return {
    x: det3(rhs[0]!, A[1]!, A[2]!, rhs[1]!, A[4]!, A[5]!, rhs[2]!, A[7]!, A[8]!) / d,
    y: det3(A[0]!, rhs[0]!, A[2]!, A[3]!, rhs[1]!, A[5]!, A[6]!, rhs[2]!, A[8]!) / d,
    z: det3(A[0]!, A[1]!, rhs[0]!, A[3]!, A[4]!, rhs[1]!, A[6]!, A[7]!, rhs[2]!) / d,
  };
}

/** Map base×hintWeights through a fitted dipole so all leads obey lead geometry. */
export function leadsFromHintWeights(
  base: number,
  hints: Partial<Record<LeadId, number>>,
  opts?: { /** Keep authored V1–V6 (injury current, etc.); still dipole-fit limbs */ precordial?: "dipole" | "local" },
): Record<LeadId, number> {
  const keys = LEADS.filter((l) => hints[l] != null);
  if (!keys.length) return emptyLeads();
  const v = fitCardiacVector(hints);
  const out = projectCardiacVector(base, v);
  if (opts?.precordial === "local") {
    for (const lead of ["V1", "V2", "V3", "V4", "V5", "V6"] as const) {
      if (hints[lead] != null) out[lead] = base * hints[lead]!;
    }
  }
  return out;
}

/** Einthoven / Goldberger sanity (should be ~0 after projection). */
export function limbLeadResidual(leads: Record<LeadId, number>): { einthoven: number; goldberger: number } {
  return {
    einthoven: leads.I + leads.III - leads.II,
    goldberger: leads.aVR + leads.aVL + leads.aVF,
  };
}
