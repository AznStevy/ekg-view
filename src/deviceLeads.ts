import * as THREE from "three";
import { anatomicPaceLeadRoute } from "./anatomicHeart";

export type DeviceLeadId = "ra" | "rvApex" | "rvSeptal" | "rvOt" | "his" | "lbap" | "lvCs";

export type DeviceLeadMode =
  | "none"
  | "aai"
  | "vvi"
  | "ddd"
  | "rvSeptal"
  | "rvOt"
  | "his"
  | "lbap"
  | "biv";

export type DeviceLeadsView = {
  root: THREE.Group;
  setMode: (mode: DeviceLeadMode) => void;
  setVisible: (v: boolean) => void;
  getMode: () => DeviceLeadMode;
};

type LeadSpec = {
  label: string;
  /** Full hover title */
  name: string;
  detail: string;
  color: number;
};

/** Route geometry comes from the anatomic heart (SVC → RA → TV / CS → tip). */
const LEADS: Record<DeviceLeadId, LeadSpec> = {
  // RA appendage — amber-orange, not SA gold (#f0c040)
  ra: {
    label: "RA",
    name: "RA lead · appendage",
    detail: "Atrial pace/sense · SVC → RA → appendage",
    color: 0xff8a1a,
  },
  // RV apical — indigo, not RBB cyan (#5ec8ff)
  rvApex: {
    label: "RV",
    name: "RV lead · apex",
    detail: "Ventricular pace/sense · SVC → RA → TV → RV apex",
    color: 0x4361ee,
  },
  rvSeptal: {
    label: "RVs",
    name: "RV lead · mid septum",
    detail: "Septal RV pace · myocardial capture near right septal face",
    color: 0x4895ef,
  },
  rvOt: {
    label: "RVOT",
    name: "RV lead · outflow tract",
    detail: "RVOT pace · superior septal / free-wall outflow",
    color: 0x4cc9f0,
  },
  his: {
    label: "His",
    name: "His-bundle lead",
    detail: "Selective / nonselective His capture · septal tricuspid annulus",
    color: 0x9b5de5,
  },
  // LBAP — violet, not LBB green (#6ae0a8)
  lbap: {
    label: "LBAP",
    name: "LBAP lead · left bundle area",
    detail: "Conduction-system pace · deep septal / LBB capture",
    color: 0xb517ff,
  },
  lvCs: {
    label: "LV",
    name: "LV lead · coronary sinus",
    detail: "CRT LV pace · coronary sinus to a lateral LV vein",
    color: 0xff006e,
  },
};

const MODE_LEADS: Record<DeviceLeadMode, DeviceLeadId[]> = {
  none: [],
  aai: ["ra"],
  vvi: ["rvApex"],
  ddd: ["ra", "rvApex"],
  rvSeptal: ["ra", "rvSeptal"],
  rvOt: ["ra", "rvOt"],
  his: ["ra", "his"],
  lbap: ["ra", "lbap"],
  biv: ["ra", "rvApex", "lvCs"],
};

export function deviceLeadTip(id: DeviceLeadId): [number, number, number] {
  const t = anatomicPaceLeadRoute(id).tip;
  return [t[0], t[1], t[2]];
}

export function deviceLeadColor(id: DeviceLeadId): number {
  return LEADS[id].color;
}

export function deviceLeadsForMode(mode: DeviceLeadMode): DeviceLeadId[] {
  return MODE_LEADS[mode];
}

export function deviceLeadTissue(id: DeviceLeadId): "atrial" | "ventricular" {
  return id === "ra" ? "atrial" : "ventricular";
}

/** Whether the tip primarily captures conduction tissue (His/LBAP) vs myocardium. */
export function deviceLeadCapture(id: DeviceLeadId): "myocardium" | "conduction" {
  return id === "his" || id === "lbap" ? "conduction" : "myocardium";
}

function tagDeviceLeadMesh(mesh: THREE.Mesh, id: DeviceLeadId, spec: LeadSpec): void {
  mesh.userData.isDeviceLead = true;
  mesh.userData.deviceLeadId = id;
  mesh.userData.segmentName = spec.name;
  mesh.userData.segmentDetail = spec.detail;
  mesh.userData.leadLabel = spec.label;
  mesh.userData.leadColor = `#${spec.color.toString(16).padStart(6, "0")}`;
  mesh.userData.baseEmissive = mesh.material instanceof THREE.MeshStandardMaterial
    ? mesh.material.emissiveIntensity
    : 0.15;
}

function makeLead(id: DeviceLeadId): THREE.Group {
  const spec = LEADS[id];
  const route = anatomicPaceLeadRoute(id);
  const g = new THREE.Group();
  g.name = `device-${id}`;
  g.userData.deviceLeadId = id;

  const curve = new THREE.CatmullRomCurve3(
    route.path.map(([x, y, z]) => new THREE.Vector3(x, y, z)),
    false,
    "centripetal",
    0.5,
  );
  const wire = new THREE.Mesh(
    new THREE.TubeGeometry(curve, Math.max(32, route.path.length * 12), 0.012, 6, false),
    new THREE.MeshStandardMaterial({
      color: 0xc8d0d8,
      metalness: 0.7,
      roughness: 0.25,
      emissive: 0x223038,
      emissiveIntensity: 0.15,
    }),
  );
  wire.name = `device-wire-${id}`;
  tagDeviceLeadMesh(wire, id, spec);
  g.add(wire);

  const tipMat = new THREE.MeshStandardMaterial({
    color: spec.color,
    emissive: spec.color,
    emissiveIntensity: 0.55,
    metalness: 0.45,
    roughness: 0.35,
  });
  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.048, 14, 12), tipMat);
  tip.position.set(...route.tip);
  tip.name = `device-tip-${id}`;
  tagDeviceLeadMesh(tip, id, spec);
  g.add(tip);

  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 48;
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, 128, 48);
  ctx.font = "600 26px Outfit, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#e6eaed";
  ctx.fillText(spec.label, 64, 24);
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: new THREE.CanvasTexture(canvas),
      transparent: true,
      depthTest: false,
      depthWrite: false,
    }),
  );
  sprite.scale.set(0.32, 0.12, 1);
  sprite.position.set(route.tip[0] + 0.08, route.tip[1] + 0.1, route.tip[2] + 0.08);
  g.add(sprite);

  g.visible = false;
  return g;
}

export function createDeviceLeads(): DeviceLeadsView {
  const root = new THREE.Group();
  root.name = "deviceLeads";
  root.visible = false;

  const tips = (Object.keys(LEADS) as DeviceLeadId[]).map((id) => {
    const g = makeLead(id);
    root.add(g);
    return g;
  });

  let mode: DeviceLeadMode = "none";

  function setMode(next: DeviceLeadMode) {
    mode = next;
    const on = new Set(MODE_LEADS[next]);
    for (const g of tips) {
      const id = g.userData.deviceLeadId as DeviceLeadId;
      g.visible = on.has(id);
    }
    root.visible = next !== "none";
  }

  return {
    root,
    setMode,
    setVisible: (v) => {
      root.visible = v && mode !== "none";
    },
    getMode: () => mode,
  };
}

/** Modes that place device leads (excludes malfunctions). */
export const PACED_BASE_MODES: {
  mode: Exclude<DeviceLeadMode, "none">;
  short: string;
  name: string;
}[] = [
  { mode: "aai", short: "AAI", name: "RA lead" },
  { mode: "vvi", short: "VVI", name: "RV apical lead" },
  { mode: "ddd", short: "DDD", name: "RA + RV leads" },
  { mode: "rvSeptal", short: "RVs", name: "RA + RV septal" },
  { mode: "rvOt", short: "RVOT", name: "RA + RVOT" },
  { mode: "his", short: "His", name: "RA + His" },
  { mode: "lbap", short: "LBAP", name: "RA + LBAP" },
  { mode: "biv", short: "BiV", name: "RA + RV + LV" },
];

export function isPacingFailureFinding(finding: string): boolean {
  return finding === "failureToPace" || finding === "failureToCapture" || finding === "failureToSense";
}

/** Map paced findings → which device leads to show. Failures use `failureBaseMode`. */
export function deviceModeForFinding(
  finding: string,
  failureBaseMode: DeviceLeadMode = "ddd",
): DeviceLeadMode {
  switch (finding) {
    case "pacedVentricular":
      return "vvi";
    case "pacedDual":
      return "ddd";
    case "pacedRvSeptal":
      return "rvSeptal";
    case "pacedRvot":
      return "rvOt";
    case "pacedHis":
      return "his";
    case "pacedLbap":
      return "lbap";
    case "pacedBiv":
      return "biv";
    case "pacedAtrial":
      return "aai";
    case "failureToPace":
    case "failureToCapture":
    case "failureToSense":
      return failureBaseMode !== "none" ? failureBaseMode : "ddd";
    default:
      return "none";
  }
}
