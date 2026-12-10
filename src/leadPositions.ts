import * as THREE from "three";
import type { LeadId } from "./leadAxes";
import { FRONTAL_LEAD_ANGLE_DEG, PRECORDIAL_ANGLE_DEG } from "./leadAxes";

export type LeadView = {
  root: THREE.Group;
  setVisible: (v: boolean) => void;
  /**
   * Draw the projection of the cardiac resultant onto each lead axis
   * (same voltages as the strip / gold arrow).
   */
  updateComponents: (voltages: Partial<Record<LeadId, number>>) => void;
};

type LeadMarker = {
  id: string;
  label: string;
  pos: [number, number, number];
  color: number;
};

/**
 * Patient frame: +X left, +Y superior, +Z anterior.
 * Limb electrodes form Einthoven triangle; V1–V6 wrap the precordium.
 */
export const LIMB_ELECTRODES: LeadMarker[] = [
  { id: "RA", label: "RA", pos: [-1.55, 0.95, 0.35], color: 0xe07070 },
  { id: "LA", label: "LA", pos: [1.55, 0.95, 0.35], color: 0x70c0e0 },
  { id: "LL", label: "LL", pos: [0.15, -1.85, 0.55], color: 0x70e0a0 },
  { id: "RL", label: "RL (Gnd)", pos: [-0.15, -1.85, -0.15], color: 0x8899a8 },
];

export const PRECORDIAL_ELECTRODES: LeadMarker[] = [
  { id: "V1", label: "V1", pos: [-0.15, 0.15, 1.55], color: 0x3db8c8 },
  { id: "V2", label: "V2", pos: [0.2, 0.12, 1.6], color: 0x3db8c8 },
  { id: "V3", label: "V3", pos: [0.55, -0.05, 1.45], color: 0x3db8c8 },
  { id: "V4", label: "V4", pos: [0.95, -0.25, 1.2], color: 0x3db8c8 },
  { id: "V5", label: "V5", pos: [1.25, -0.2, 0.75], color: 0x3db8c8 },
  { id: "V6", label: "V6", pos: [1.4, -0.15, 0.25], color: 0x3db8c8 },
];

function makeLabelSprite(text: string, color: string): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 64;
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, 128, 64);
  ctx.font = "600 28px Outfit, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.fillText(text, 64, 32);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(0.35, 0.175, 1);
  sprite.position.y = 0.12;
  return sprite;
}

function makeElectrode(m: LeadMarker): THREE.Group {
  const g = new THREE.Group();
  g.name = `lead-${m.id}`;
  const mat = new THREE.MeshStandardMaterial({
    color: m.color,
    emissive: m.color,
    emissiveIntensity: 0.35,
    roughness: 0.4,
    metalness: 0.2,
  });
  const ball = new THREE.Mesh(new THREE.SphereGeometry(0.055, 14, 12), mat);
  g.add(ball);
  const label = makeLabelSprite(m.label, "#e6eaed");
  g.add(label);
  g.position.set(...m.pos);
  return g;
}

function lineBetween(
  a: THREE.Vector3,
  b: THREE.Vector3,
  color: number,
  opacity = 0.35,
): THREE.Line {
  const geo = new THREE.BufferGeometry().setFromPoints([a, b]);
  const mat = new THREE.LineBasicMaterial({
    color,
    transparent: true,
    opacity,
    depthWrite: false,
  });
  return new THREE.Line(geo, mat);
}

function midpoint(a: THREE.Vector3, b: THREE.Vector3): THREE.Vector3 {
  return a.clone().add(b).multiplyScalar(0.5);
}

/** Label sitting in the scene, not parented above an electrode ball. */
function placeLabel(text: string, pos: THREE.Vector3, color: string): THREE.Sprite {
  const sprite = makeLabelSprite(text, color);
  sprite.position.copy(pos);
  sprite.scale.set(0.5, 0.25, 1);
  return sprite;
}

type ComponentSlot = {
  id: LeadId;
  /** Unit axis toward the positive pole, in patient frame (+Y superior). */
  axis: THREE.Vector3;
  origin: THREE.Vector3;
  color: number;
  /** Max arrow length along this axis (scene units). */
  maxLen: number;
  arrow: THREE.ArrowHelper;
};

function makeComponentArrow(color: number, overlay = false): THREE.ArrowHelper {
  const arrow = new THREE.ArrowHelper(
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(0, 0, 0),
    0.4,
    color,
    0.14,
    0.09,
  );
  arrow.line.material = new THREE.LineBasicMaterial({
    color,
    transparent: true,
    opacity: 0.92,
    depthTest: !overlay,
    depthWrite: !overlay,
  });
  const cm = arrow.cone.material;
  if (cm instanceof THREE.MeshBasicMaterial) {
    cm.transparent = true;
    cm.opacity = 0.95;
    cm.depthTest = !overlay;
    cm.depthWrite = !overlay;
  }
  if (overlay) {
    arrow.line.renderOrder = 30;
    arrow.cone.renderOrder = 30;
  }
  arrow.visible = false;
  return arrow;
}

/** Spatial ECG electrode positions + Einthoven triangle + lead-component arrows */
export function createLeadPositions(): LeadView {
  const root = new THREE.Group();
  root.name = "leadPositions";
  root.visible = false;

  for (const m of [...LIMB_ELECTRODES, ...PRECORDIAL_ELECTRODES]) {
    root.add(makeElectrode(m));
  }

  const ra = new THREE.Vector3(...LIMB_ELECTRODES[0]!.pos);
  const la = new THREE.Vector3(...LIMB_ELECTRODES[1]!.pos);
  const ll = new THREE.Vector3(...LIMB_ELECTRODES[2]!.pos);
  const center = ra.clone().add(la).add(ll).multiplyScalar(1 / 3);

  // Einthoven triangle: I = RA–LA, II = RA–LL, III = LA–LL
  root.add(lineBetween(ra, la, 0xe8c56a, 0.55));
  root.add(lineBetween(ra, ll, 0xe8c56a, 0.55));
  root.add(lineBetween(la, ll, 0xe8c56a, 0.55));

  // Hexaxial reference: every limb lead (bipolar sides moved to the centre, plus the
  // Goldberger leads) as one axis through the triangle centre. Bright + half, dim −
  // half, name just past the + end so it sits clear of the heart.
  const frontalColors: Record<keyof typeof FRONTAL_LEAD_ANGLE_DEG, number> = {
    I: 0xf0d080,
    II: 0xf0d080,
    III: 0xf0d080,
    aVR: 0xe07070,
    aVL: 0x70c0e0,
    aVF: 0x70e0a0,
  };
  const frontalCss: Record<keyof typeof FRONTAL_LEAD_ANGLE_DEG, string> = {
    I: "#f0d080",
    II: "#f0d080",
    III: "#f0d080",
    aVR: "#f0a0a0",
    aVL: "#9fd4f0",
    aVF: "#9ee0b8",
  };
  const frontalAxis: Record<keyof typeof FRONTAL_LEAD_ANGLE_DEG, THREE.Vector3> = {
    I: la.clone().sub(ra).normalize(),
    II: ll.clone().sub(ra).normalize(),
    III: ll.clone().sub(la).normalize(),
    aVR: ra.clone().sub(midpoint(la, ll)).normalize(),
    aVL: la.clone().sub(midpoint(ra, ll)).normalize(),
    aVF: ll.clone().sub(midpoint(ra, la)).normalize(),
  };
  const hexR = Math.max(ra.distanceTo(center), la.distanceTo(center), ll.distanceTo(center)) * 1.12;
  for (const id of Object.keys(frontalAxis) as (keyof typeof FRONTAL_LEAD_ANGLE_DEG)[]) {
    const axis = frontalAxis[id];
    const color = frontalColors[id];
    root.add(lineBetween(center, center.clone().addScaledVector(axis, hexR), color, 0.5));
    root.add(lineBetween(center, center.clone().addScaledVector(axis, -hexR), color, 0.16));
    root.add(placeLabel(id, center.clone().addScaledVector(axis, hexR + 0.26), frontalCss[id]));
  }

  // Thin wires from electrodes toward heart center
  const heart = new THREE.Vector3(0, -0.1, 0.1);
  for (const m of PRECORDIAL_ELECTRODES) {
    root.add(lineBetween(new THREE.Vector3(...m.pos), heart, 0x3db8c8, 0.18));
  }

  // Chest arc hint for V leads
  const arcPts: THREE.Vector3[] = PRECORDIAL_ELECTRODES.map((m) => new THREE.Vector3(...m.pos));
  const arcGeo = new THREE.BufferGeometry().setFromPoints(arcPts);
  root.add(
    new THREE.Line(
      arcGeo,
      new THREE.LineBasicMaterial({
        color: 0x3db8c8,
        transparent: true,
        opacity: 0.25,
      }),
    ),
  );

  // —— Component vectors: projection of the resultant onto each lead axis ——
  const components = new THREE.Group();
  components.name = "leadComponents";
  root.add(components);

  const slots: ComponentSlot[] = [];

  // Limb components: projection of the resultant on each hexaxial line, from the centre.
  for (const id of Object.keys(frontalAxis) as (keyof typeof FRONTAL_LEAD_ANGLE_DEG)[]) {
    const arrow = makeComponentArrow(frontalColors[id], true);
    components.add(arrow);
    slots.push({
      id,
      axis: frontalAxis[id],
      origin: center.clone(),
      color: frontalColors[id],
      maxLen: hexR * 0.8,
      arrow,
    });
  }

  // V leads: radial from the heart toward each chest electrode
  for (const m of PRECORDIAL_ELECTRODES) {
    const id = m.id as LeadId;
    if (!(id in PRECORDIAL_ANGLE_DEG)) continue;
    const tip = new THREE.Vector3(...m.pos);
    const axis = tip.clone().sub(heart).normalize();
    const arrow = makeComponentArrow(0x5ec8d8);
    components.add(arrow);
    slots.push({
      id,
      axis,
      origin: heart.clone().lerp(tip, 0.28),
      color: 0x5ec8d8,
      maxLen: tip.distanceTo(heart) * 0.4,
      arrow,
    });
  }

  // Gold resultant at Einthoven center — same dipole the heart arrow uses
  const resultant = makeComponentArrow(0xf0c040, true);
  resultant.setLength(1.1, 0.32, 0.2);
  components.add(resultant);
  const resultantDir = new THREE.Vector3(1, 0, 0);

  const updateComponents = (voltages: Partial<Record<LeadId, number>>) => {
    if (!root.visible) {
      for (const s of slots) s.arrow.visible = false;
      resultant.visible = false;
      return;
    }

    // Reconstruct patient-frame dipole from the strip (hex +Y inferior → patient −Y)
    let sx = 0;
    let syInf = 0;
    let sz = 0;
    let n = 0;
    for (const id of Object.keys(FRONTAL_LEAD_ANGLE_DEG) as (keyof typeof FRONTAL_LEAD_ANGLE_DEG)[]) {
      const v = voltages[id];
      if (v == null || !Number.isFinite(v)) continue;
      const a = (FRONTAL_LEAD_ANGLE_DEG[id] * Math.PI) / 180;
      sx += v * Math.cos(a);
      syInf += v * Math.sin(a);
      n++;
    }
    for (const id of Object.keys(PRECORDIAL_ANGLE_DEG) as (keyof typeof PRECORDIAL_ANGLE_DEG)[]) {
      const v = voltages[id];
      if (v == null || !Number.isFinite(v)) continue;
      const a = (PRECORDIAL_ANGLE_DEG[id] * Math.PI) / 180;
      sx += v * Math.cos(a) * 0.55;
      sz += v * Math.sin(a);
      n++;
    }
    if (n > 0) {
      resultantDir.set(sx, -syInf, sz);
      const m = resultantDir.length();
      if (m > 1e-4) {
        resultantDir.multiplyScalar(1 / m);
        const strength = Math.min(1.35, m * 0.55);
        const len = 0.55 + 0.95 * strength;
        resultant.visible = strength > 0.04;
        resultant.position.copy(center);
        resultant.setDirection(resultantDir);
        resultant.setLength(len, len * 0.3, len * 0.18);
        resultant.setColor(0xf0c040);
        const lm = resultant.line.material;
        if (lm instanceof THREE.LineBasicMaterial) lm.opacity = 0.98;
        const cm = resultant.cone.material;
        if (cm instanceof THREE.MeshBasicMaterial) cm.opacity = 0.98;
      } else {
        resultant.visible = false;
      }
    } else {
      resultant.visible = false;
    }

    for (const s of slots) {
      const v = voltages[s.id] ?? 0;
      const mag = Math.abs(v);
      if (mag < 0.03) {
        s.arrow.visible = false;
        continue;
      }
      const len = Math.min(s.maxLen, 0.12 + mag * s.maxLen * 0.95);
      const dir = v >= 0 ? s.axis : s.axis.clone().multiplyScalar(-1);
      s.arrow.visible = true;
      s.arrow.position.copy(s.origin);
      s.arrow.setDirection(dir);
      s.arrow.setLength(len, Math.min(0.2, len * 0.38), Math.min(0.12, len * 0.24));
      s.arrow.setColor(s.color);
      const opacity = Math.min(0.95, 0.35 + mag * 0.55);
      const lm = s.arrow.line.material;
      if (lm instanceof THREE.LineBasicMaterial) lm.opacity = opacity;
      const cm = s.arrow.cone.material;
      if (cm instanceof THREE.MeshBasicMaterial) cm.opacity = opacity;
    }
  };

  return {
    root,
    setVisible: (v: boolean) => {
      root.visible = v;
      if (!v) {
        for (const s of slots) s.arrow.visible = false;
        resultant.visible = false;
      }
    },
    updateComponents,
  };
}
