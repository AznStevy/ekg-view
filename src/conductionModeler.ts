import "./conductionModeler.css";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { createAnatomicHeartGroup, nearestHeartSurface } from "./anatomicHeart";
import {
  BRANCH_SPECS,
  MAJOR_LANDMARKS,
  SEGMENT_HEX,
  landmarkLabel,
  organicBranchPoints,
  repairTopology,
  resolveBranchPoints,
  seedConductionLayout,
  uniqueLandmarkKey,
  type ConductionLayout,
  type PointRef,
  type Vec3,
} from "./conductionLayout";

const STORE_KEY = "ekg-view-conduction-layout-v20";
const MAJOR_SET = new Set<string>(MAJOR_LANDMARKS);
type AxisMode = "view" | "x" | "y" | "z";

type HandleKind = "landmark" | "bend";
type HandleUser = { kind: HandleKind; key?: string; branch?: number; index?: number };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const canvas = $<HTMLCanvasElement>("view");
const selName = $("sel-name");
const pxIn = $<HTMLInputElement>("px");
const pyIn = $<HTMLInputElement>("py");
const pzIn = $<HTMLInputElement>("pz");
const snapEl = $<HTMLInputElement>("snap");
const soloEl = $<HTMLInputElement>("solo");
const allBendsEl = $<HTMLInputElement>("all-bends");
const allNodesEl = $<HTMLInputElement>("all-nodes");
const showFlutterEl = $<HTMLInputElement>("show-flutter");
const showPurkEl = $<HTMLInputElement>("show-purk");
const showKentEl = $<HTMLInputElement>("show-kent");
const heartOpEl = $<HTMLInputElement>("heart-opacity");
const nodeNameEl = $<HTMLInputElement>("node-name");
const hoverLabel = $("hover-label");
const selLabel = $("sel-label");
const topologyEl = $("topology");
const connectBtn = $("connect");
const landmarkList = $("landmark-list");
const branchList = $("branch-list");

let layout = loadLayout();
let selectedBranch = 0;
let selected: HandleUser | null = { kind: "landmark", key: "sa" };
let persistTimer = 0;
let axisMode: AxisMode = "view";
let connectMode = false;
let connectFrom: string | null = null;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0a1218);

const camera = new THREE.PerspectiveCamera(42, 1, 0.05, 40);
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

scene.add(new THREE.AmbientLight(0xb8c8d4, 0.7));
const key = new THREE.DirectionalLight(0xfff4ea, 1.15);
key.position.set(-1.2, 1.6, 2.4);
scene.add(key);
const fill = new THREE.DirectionalLight(0x88aacc, 0.45);
fill.position.set(1.4, -0.4, -1.2);
scene.add(fill);

const heart = createAnatomicHeartGroup();
scene.add(heart);
applyHeartOpacity(Number(heartOpEl.value) / 100);

const tubesG = new THREE.Group();
const handlesG = new THREE.Group();
const polyG = new THREE.Group();
scene.add(tubesG, handlesG, polyG);

const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.target.set(0.05, -0.15, 0.05);
camera.position.set(0.05, -0.15, 3.6);

const raycaster = new THREE.Raycaster();
raycaster.params.Line = { threshold: 0.08 };
const pointer = new THREE.Vector2();
const handleGeo = new THREE.SphereGeometry(1, 18, 14);
const pointerDown = new THREE.Vector2();
const dragPlane = new THREE.Plane();
const dragHit = new THREE.Vector3();
const camDir = new THREE.Vector3();
const camRight = new THREE.Vector3();
const camUp = new THREE.Vector3();

let dragMesh: THREE.Object3D | null = null;
let dragging = false;

canvas.tabIndex = 0;

function setPointer(clientX: number, clientY: number): void {
  const rect = canvas.getBoundingClientRect();
  pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
}

function hitHandle(clientX: number, clientY: number): THREE.Intersection | null {
  setPointer(clientX, clientY);
  return raycaster.intersectObjects(handlesG.children, false)[0] ?? null;
}

canvas.addEventListener(
  "pointerdown",
  (ev) => {
    if (ev.button !== 0) return;
    pointerDown.set(ev.clientX, ev.clientY);
    canvas.focus();
    const hit = hitHandle(ev.clientX, ev.clientY);
    if (!hit) return;
    ev.stopPropagation();
    const data = hit.object.userData as HandleUser;
    if ((connectMode || ev.shiftKey) && data.kind === "landmark" && data.key) {
      joinLandmark(data.key);
      return;
    }
    orbit.enabled = false;
    dragging = true;
    dragMesh = hit.object;
    selected = { ...data };
    if (data.kind === "bend" && data.branch != null) selectedBranch = data.branch;
    camera.getWorldDirection(camDir);
    dragPlane.setFromNormalAndCoplanarPoint(camDir, hit.object.position);
    canvas.setPointerCapture(ev.pointerId);
    canvas.style.cursor = "grabbing";
    refreshUi();
  },
  true,
);

canvas.addEventListener("pointermove", (ev) => {
  if (dragging && dragMesh) {
    setPointer(ev.clientX, ev.clientY);
    const next = dragPoint(dragMesh.position);
    if (next) applyWorld(next, snapEl.checked);
    return;
  }
  const hit = hitHandle(ev.clientX, ev.clientY);
  canvas.style.cursor = hit ? "grab" : "";
  if (hit) {
    hoverLabel.hidden = false;
    hoverLabel.textContent = handleTitle(hit.object.userData as HandleUser);
    hoverLabel.style.left = `${ev.clientX}px`;
    hoverLabel.style.top = `${ev.clientY}px`;
  } else {
    hoverLabel.hidden = true;
  }
});

canvas.addEventListener("pointerup", (ev) => {
  if (dragging) {
    dragging = false;
    dragMesh = null;
    orbit.enabled = true;
    if (snapEl.checked) snapSelected();
    persist();
    rebuildGraphics(false);
    try {
      canvas.releasePointerCapture(ev.pointerId);
    } catch {
      /* already released */
    }
    return;
  }
  const dx = ev.clientX - pointerDown.x;
  const dy = ev.clientY - pointerDown.y;
  if (dx * dx + dy * dy > 16) return;
  pick(ev.clientX, ev.clientY, false);
});

canvas.addEventListener("pointerleave", () => {
  if (!dragging) hoverLabel.hidden = true;
});

canvas.addEventListener("dblclick", (ev) => {
  ev.preventDefault();
  pick(ev.clientX, ev.clientY, true);
});

window.addEventListener("keydown", (ev) => {
  const target = ev.target;
  if (target instanceof HTMLTextAreaElement) return;
  if (target instanceof HTMLInputElement && (target.type === "number" || target.type === "text")) return;
  if (nudgeFromKey(ev)) {
    ev.preventDefault();
    return;
  }
  if (ev.key === "Delete" || ev.key === "Backspace") {
    ev.preventDefault();
    if (selected?.kind === "landmark") deleteNode();
    else deleteBend();
  } else if (ev.key === "a" || ev.key === "A") {
    addBend();
  } else if (ev.key === "n" || ev.key === "N") {
    addNode();
  }
});

$("add-bend").addEventListener("click", addBend);
$("del-bend").addEventListener("click", deleteBend);
$("add-node").addEventListener("click", addNode);
$("rename").addEventListener("click", renameSelected);
$("del-node").addEventListener("click", deleteNode);
$("new-branch").addEventListener("click", newBranch);
$("del-branch").addEventListener("click", deleteBranch);
connectBtn.addEventListener("click", () => {
  connectMode = !connectMode;
  connectFrom = null;
  connectBtn.classList.toggle("armed", connectMode);
  flash(connectMode ? "Click two nodes to connect them" : "Connect off");
});
$("z-minus").addEventListener("click", () => nudgeWorld(2, -0.02));
$("z-plus").addEventListener("click", () => nudgeWorld(2, 0.02));
$("snap-one").addEventListener("click", () => {
  snapSelected();
  persist();
});
for (const btn of document.querySelectorAll<HTMLButtonElement>("#axis-btns button")) {
  btn.addEventListener("click", () => {
    axisMode = btn.dataset.axis as AxisMode;
    for (const other of document.querySelectorAll<HTMLButtonElement>("#axis-btns button")) {
      other.classList.toggle("active", other === btn);
    }
  });
}
nodeNameEl.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    ev.preventDefault();
    renameSelected();
  }
});
$("export").addEventListener("click", downloadJson);
$("copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText(JSON.stringify(layout, null, 2));
  flash("Copied JSON");
});
$("copy-ts").addEventListener("click", async () => {
  await navigator.clipboard.writeText(landmarksAsTs(layout));
  flash("Copied landmarks TS");
});
$("reset").addEventListener("click", () => {
  if (!confirm("Reset all points back to the current anatomic seed?")) return;
  localStorage.removeItem(STORE_KEY);
  layout = seedConductionLayout();
  selectedBranch = 0;
  selected = { kind: "landmark", key: "sa" };
  rebuildAll();
});
$<HTMLInputElement>("import").addEventListener("change", async (ev) => {
  const file = (ev.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text()) as ConductionLayout;
    if (parsed.version !== 1 || !parsed.landmarks || !parsed.branches) throw new Error("bad");
    layout = repairTopology(parsed);
    selectedBranch = 0;
    selected = { kind: "landmark", key: Object.keys(layout.landmarks)[0] ?? "sa" };
    rebuildAll();
    persist();
  } catch {
    flash("Could not read that JSON");
  }
  (ev.target as HTMLInputElement).value = "";
});

heartOpEl.addEventListener("input", () => applyHeartOpacity(Number(heartOpEl.value) / 100));
soloEl.addEventListener("change", () => rebuildGraphics(false));
allBendsEl.addEventListener("change", () => rebuildGraphics(false));
allNodesEl.addEventListener("change", () => rebuildGraphics(false));
showFlutterEl.addEventListener("change", () => rebuildGraphics(true));
showPurkEl.addEventListener("change", () => rebuildGraphics(true));
showKentEl.addEventListener("change", () => rebuildGraphics(true));

for (const el of [pxIn, pyIn, pzIn]) {
  el.addEventListener("change", () => {
    const p: Vec3 = [Number(pxIn.value), Number(pyIn.value), Number(pzIn.value)];
    writeSelected(p);
    rebuildAll();
    persist();
  });
}

window.addEventListener("resize", resize);
resize();
rebuildAll();
renderer.setAnimationLoop(() => {
  orbit.update();
  updateSelLabel();
  renderer.render(scene, camera);
});

function loadLayout(): ConductionLayout {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return seedConductionLayout();
    const parsed = JSON.parse(raw) as ConductionLayout;
    if (parsed.version !== 1 || !parsed.landmarks || !parsed.branches?.length) {
      return seedConductionLayout();
    }
    return repairTopology(parsed);
  } catch {
    return seedConductionLayout();
  }
}

function persist(): void {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    localStorage.setItem(STORE_KEY, JSON.stringify(layout));
  }, 200);
}

function applyHeartOpacity(opacity: number): void {
  heart.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mat = obj.material;
    if (mat instanceof THREE.MeshStandardMaterial) {
      mat.transparent = true;
      mat.opacity = obj.parent?.name === "anatomy-vessels" ? opacity * 0.45 : opacity;
      mat.depthWrite = false;
    }
  });
}

function resize(): void {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  camera.aspect = w / Math.max(1, h);
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
}

function copyPt(p: Vec3): Vec3 {
  return [p[0], p[1], p[2]];
}

function writeSelected(p: Vec3): void {
  if (!selected) return;
  if (selected.kind === "landmark" && selected.key) {
    layout.landmarks[selected.key] = copyPt(p);
    return;
  }
  if (selected.kind === "bend" && selected.branch != null && selected.index != null) {
    const branch = layout.branches[selected.branch];
    if (!branch) return;
    const slot = branch.points[selected.index];
    if (!slot) return;
    if ("landmark" in slot) {
      layout.landmarks[slot.landmark] = copyPt(p);
      selected = { kind: "landmark", key: slot.landmark };
    } else {
      slot.bend = copyPt(p);
    }
  }
}

function selectedWorld(): Vec3 | null {
  if (!selected) return null;
  if (selected.kind === "landmark" && selected.key) {
    return layout.landmarks[selected.key] ?? null;
  }
  if (selected.kind === "bend" && selected.branch != null && selected.index != null) {
    const branch = layout.branches[selected.branch];
    if (!branch) return null;
    const pts = resolveBranchPoints(layout, branch);
    return pts[selected.index] ?? null;
  }
  return null;
}

function applyWorld(p: Vec3, snap: boolean): void {
  const q = snap ? nearestHeartSurface(p, 0.07) : copyPt(p);
  writeSelected(q);
  if (dragMesh) dragMesh.position.set(...q);
  else {
    const mesh = findHandleMesh(selected);
    if (mesh) mesh.position.set(...q);
  }
  rebuildTubes();
  syncSiblingHandles();
  syncXyz();
}

function snapSelected(): void {
  const p = selectedWorld();
  if (!p) return;
  applyWorld(nearestHeartSurface(p, 0.07), false);
  persist();
}

function cameraAxes(): { right: THREE.Vector3; up: THREE.Vector3; fwd: THREE.Vector3 } {
  camera.getWorldDirection(camDir);
  camRight.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
  camUp.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
  return { right: camRight, up: camUp, fwd: camDir };
}

function nudgeWorld(axis: 0 | 1 | 2, delta: number): void {
  const p = selectedWorld();
  if (!p) return;
  const next = copyPt(p);
  next[axis] += delta;
  applyWorld(next, false);
  persist();
}

function dragPoint(origin: THREE.Vector3): Vec3 | null {
  if (axisMode === "view") {
    if (!raycaster.ray.intersectPlane(dragPlane, dragHit)) return null;
    return [dragHit.x, dragHit.y, dragHit.z];
  }
  const axis = new THREE.Vector3(axisMode === "x" ? 1 : 0, axisMode === "y" ? 1 : 0, axisMode === "z" ? 1 : 0);
  cameraAxes();
  if (Math.abs(raycaster.ray.direction.dot(axis)) > 0.85) {
    const n = Math.abs(camRight.dot(axis)) > 0.85 ? camUp : camRight;
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, origin);
    if (!raycaster.ray.intersectPlane(plane, dragHit)) return null;
    const t = dragHit.clone().sub(origin).dot(axis);
    const hit = origin.clone().add(axis.clone().multiplyScalar(t));
    return [hit.x, hit.y, hit.z];
  }
  const hit = closestOnAxis(origin, axis);
  return [hit.x, hit.y, hit.z];
}

function closestOnAxis(origin: THREE.Vector3, axis: THREE.Vector3): THREE.Vector3 {
  const ro = raycaster.ray.origin;
  const rd = raycaster.ray.direction;
  const w0 = ro.clone().sub(origin);
  const a = rd.dot(rd);
  const b = rd.dot(axis);
  const c = axis.dot(axis);
  const d = rd.dot(w0);
  const e = axis.dot(w0);
  const denom = a * c - b * b;
  const tAxis = Math.abs(denom) < 1e-8 ? 0 : (a * e - b * d) / denom;
  return origin.clone().add(axis.clone().multiplyScalar(tAxis));
}

function nudgeFromKey(ev: KeyboardEvent): boolean {
  const p = selectedWorld();
  if (!p) return false;
  const step = ev.shiftKey ? 0.004 : ev.altKey ? 0.04 : 0.016;
  if (ev.key === "q" || ev.key === "Q") {
    nudgeWorld(2, -step);
    return true;
  }
  if (ev.key === "e" || ev.key === "E") {
    nudgeWorld(2, step);
    return true;
  }
  const { right, up, fwd } = cameraAxes();
  let dx = 0;
  let dy = 0;
  let dz = 0;
  switch (ev.key) {
    case "ArrowLeft":
      dx = -1;
      break;
    case "ArrowRight":
      dx = 1;
      break;
    case "ArrowUp":
      dy = 1;
      break;
    case "ArrowDown":
      dy = -1;
      break;
    case "PageUp":
    case ".":
    case ">":
      dz = -1;
      break;
    case "PageDown":
    case ",":
    case "<":
      dz = 1;
      break;
    default:
      return false;
  }
  if (axisMode === "x") {
    nudgeWorld(0, (dx || dy) * step);
    return true;
  }
  if (axisMode === "y") {
    nudgeWorld(1, dy * step);
    return true;
  }
  if (axisMode === "z") {
    nudgeWorld(2, (dy || -dz) * step);
    return true;
  }
  const next: Vec3 = [
    p[0] + right.x * dx * step + up.x * dy * step + fwd.x * dz * step,
    p[1] + right.y * dx * step + up.y * dy * step + fwd.y * dz * step,
    p[2] + right.z * dx * step + up.z * dy * step + fwd.z * dz * step,
  ];
  applyWorld(next, false);
  persist();
  return true;
}

function handleTitle(data: HandleUser): string {
  if (data.kind === "landmark" && data.key) return landmarkLabel(data.key, layout);
  const branch = data.branch != null ? layout.branches[data.branch] : undefined;
  if (data.kind === "bend" && branch && data.index != null) {
    const slot = branch.points[data.index];
    if (slot && "landmark" in slot) return landmarkLabel(slot.landmark, layout);
    return `${branch.name} · bend ${data.index}`;
  }
  return "Point";
}

function joinLandmark(key: string): void {
  if (connectMode) {
    if (!connectFrom) {
      connectFrom = key;
      selected = { kind: "landmark", key };
      flash(`Connect from ${landmarkLabel(key, layout)} — click another node`);
      refreshUi();
      return;
    }
    if (connectFrom === key) return;
    const name = `${landmarkLabel(connectFrom, layout)} → ${landmarkLabel(key, layout)}`;
    layout.branches.push({
      id: "custom",
      name,
      radiusStart: 0.012,
      radiusEnd: 0.007,
      points: [{ landmark: connectFrom }, { landmark: key }],
    });
    selectedBranch = layout.branches.length - 1;
    connectFrom = null;
    connectMode = false;
    connectBtn.classList.remove("armed");
    selected = { kind: "landmark", key };
    rebuildAll();
    persist();
    return;
  }
  const branch = layout.branches[selectedBranch];
  if (!branch) return;
  if (branch.points.some((p) => "landmark" in p && p.landmark === key)) {
    flash("Already on this branch");
    return;
  }
  branch.points.push({ landmark: key });
  selected = { kind: "bend", branch: selectedBranch, index: branch.points.length - 1 };
  rebuildAll();
  persist();
}

function addNode(): void {
  const typed = nodeNameEl.value.trim();
  const name = typed || prompt("Node name", "custom node");
  if (!name) return;
  const key = uniqueLandmarkKey(layout, name);
  const p = selectedWorld() ?? ([0, 0, 0] as Vec3);
  layout.landmarks[key] = [p[0] + 0.08, p[1], p[2]];
  layout.landmarkNames = { ...layout.landmarkNames, [key]: name };
  selected = { kind: "landmark", key };
  rebuildAll();
  persist();
}

function renameSelected(): void {
  const name = nodeNameEl.value.trim();
  if (!name) return;
  if (selected?.kind === "landmark" && selected.key) {
    layout.landmarkNames = { ...layout.landmarkNames, [selected.key]: name };
  } else {
    const branch = layout.branches[selectedBranch];
    if (branch) branch.name = name;
  }
  rebuildAll();
  persist();
}

function deleteNode(): void {
  if (selected?.kind !== "landmark" || !selected.key) return;
  const key = selected.key;
  if (!confirm(`Delete node “${landmarkLabel(key, layout)}”?`)) return;
  delete layout.landmarks[key];
  if (layout.landmarkNames) delete layout.landmarkNames[key];
  for (const branch of layout.branches) {
    branch.points = branch.points.filter((p) => !("landmark" in p) || p.landmark !== key);
  }
  layout.branches = layout.branches.filter((b) => b.points.length >= 2);
  selectedBranch = Math.min(selectedBranch, Math.max(0, layout.branches.length - 1));
  selected = { kind: "landmark", key: Object.keys(layout.landmarks)[0] ?? "sa" };
  rebuildAll();
  persist();
}

function newBranch(): void {
  const name = nodeNameEl.value.trim() || prompt("Branch name", "custom tract");
  if (!name) return;
  const id = (prompt("Group id (internodal, his, rbb, lbb, custom)", "custom") ?? "custom").trim() || "custom";
  const start =
    selected?.kind === "landmark" && selected.key
      ? selected.key
      : selected?.kind === "bend" && selected.branch != null && selected.index != null
        ? landmarkKeyAt(selected.branch, selected.index)
        : null;
  const spec = BRANCH_SPECS.find((s) => s.id === id || s.name === name);
  layout.branches.push({
    id,
    name,
    radiusStart: spec?.radiusStart ?? 0.012,
    radiusEnd: spec?.radiusEnd ?? 0.007,
    points: start ? [{ landmark: start }] : [],
  });
  selectedBranch = layout.branches.length - 1;
  rebuildAll();
  persist();
  flash(start ? "Shift-click another node to extend this branch" : "Select a node, then Shift-click to add it");
}

function landmarkKeyAt(branchIndex: number, index: number): string | null {
  const slot = layout.branches[branchIndex]?.points[index];
  return slot && "landmark" in slot ? slot.landmark : null;
}

function deleteBranch(): void {
  const branch = layout.branches[selectedBranch];
  if (!branch) return;
  if (!confirm(`Delete branch “${branch.name}”?`)) return;
  layout.branches.splice(selectedBranch, 1);
  selectedBranch = Math.min(selectedBranch, Math.max(0, layout.branches.length - 1));
  rebuildAll();
  persist();
}

function groupHidden(id: string): boolean {
  if (id === "flutter" && !showFlutterEl.checked) return true;
  if ((id === "purkinjeL" || id === "purkinjeR") && !showPurkEl.checked) return true;
  if ((id === "accessory" || id === "accessoryR") && !showKentEl.checked) return true;
  return false;
}

function updateSelLabel(): void {
  const p = selectedWorld();
  if (!p) {
    selLabel.hidden = true;
    return;
  }
  const v = new THREE.Vector3(...p).project(camera);
  if (v.z > 1) {
    selLabel.hidden = true;
    return;
  }
  const rect = canvas.getBoundingClientRect();
  selLabel.hidden = false;
  selLabel.textContent = handleTitle(selected ?? { kind: "landmark" });
  selLabel.style.left = `${(v.x * 0.5 + 0.5) * rect.width + rect.left}px`;
  selLabel.style.top = `${(-v.y * 0.5 + 0.5) * rect.height + rect.top}px`;
}

function topologySummary(): string {
  const on = (name: string, a: string, b: string) => {
    const br = layout.branches.find((x) => x.name === name);
    if (!br) return false;
    const keys = br.points.filter((p): p is { landmark: string } => "landmark" in p).map((p) => p.landmark);
    return keys.includes(a) && keys.includes(b);
  };
  const bits = [
    on("Anterior internodal tract", "sa", "av") ||
    on("Middle internodal tract", "sa", "av") ||
    on("Posterior internodal (Thorel)", "sa", "av")
      ? "SA→AV"
      : "SA↛AV",
    on("Penetrating His bundle", "av", "hisPen") ? "AV→His" : "AV↛His",
    on("Right bundle branch", "hisBranch", "rbbApex") ? "His→RBB apex" : "His↛RBB",
    on("Left bundle (cascade)", "hisBranch", "lbbOrigin") ? "His→LBB" : "His↛LBB",
  ];
  return bits.join(" · ");
}

function addBend(): void {
  const branch = layout.branches[selectedBranch];
  if (!branch) return;
  const pts = resolveBranchPoints(layout, branch);
  let insertAt = pts.length - 1;
  if (selected?.kind === "bend" && selected.branch === selectedBranch && selected.index != null) {
    insertAt = Math.min(pts.length - 1, selected.index + 1);
  } else {
    let longest = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const d = dist(a, b);
      if (d > longest) {
        longest = d;
        insertAt = i + 1;
      }
    }
  }
  const a = pts[insertAt - 1] ?? pts[0]!;
  const b = pts[insertAt] ?? pts[pts.length - 1]!;
  const mid: Vec3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
  const placed = snapEl.checked ? nearestHeartSurface(mid, 0.07) : mid;
  branch.points.splice(insertAt, 0, { bend: placed });
  selected = { kind: "bend", branch: selectedBranch, index: insertAt };
  rebuildAll();
  persist();
}

function deleteBend(): void {
  if (selected?.kind !== "bend" || selected.branch == null || selected.index == null) return;
  const branch = layout.branches[selected.branch];
  if (!branch || branch.points.length <= 2) return;
  const slot = branch.points[selected.index];
  if (!slot || "landmark" in slot) {
    flash("Landmarks stay; add a bend if you need extra shape");
    return;
  }
  branch.points.splice(selected.index, 1);
  selected = {
    kind: "bend",
    branch: selected.branch,
    index: Math.min(selected.index, branch.points.length - 1),
  };
  rebuildAll();
  persist();
}

function insertBendAt(branchIndex: number, world: THREE.Vector3): void {
  const branch = layout.branches[branchIndex];
  if (!branch) return;
  const pts = resolveBranchPoints(layout, branch);
  let bestI = 0;
  let bestD = Infinity;
  const hit: Vec3 = [world.x, world.y, world.z];
  for (let i = 0; i < pts.length - 1; i++) {
    const d = distToSeg(hit, pts[i]!, pts[i + 1]!);
    if (d < bestD) {
      bestD = d;
      bestI = i;
    }
  }
  const placed = snapEl.checked ? nearestHeartSurface(hit, 0.07) : hit;
  branch.points.splice(bestI + 1, 0, { bend: placed });
  selectedBranch = branchIndex;
  selected = { kind: "bend", branch: branchIndex, index: bestI + 1 };
  rebuildAll();
  persist();
}

function pick(clientX: number, clientY: number, insert: boolean): void {
  setPointer(clientX, clientY);

  const handleHits = raycaster.intersectObjects(handlesG.children, false);
  if (handleHits[0] && !insert) {
    const data = handleHits[0].object.userData as HandleUser;
    selected = { ...data };
    if (data.kind === "bend" && data.branch != null) selectedBranch = data.branch;
    refreshUi();
    rebuildGraphics(false);
    return;
  }

  const tubeHits = raycaster.intersectObjects(tubesG.children, false);
  const hit = tubeHits[0];
  if (!hit) return;
  const branchIndex = hit.object.userData.branch as number;
  if (insert) {
    insertBendAt(branchIndex, hit.point);
    return;
  }
  selectedBranch = branchIndex;
  selected = { kind: "bend", branch: branchIndex, index: 0 };
  refreshUi();
  rebuildGraphics(false);
}

function findHandleMesh(sel: HandleUser | null): THREE.Object3D | null {
  if (!sel) return null;
  for (const child of handlesG.children) {
    const data = child.userData as HandleUser;
    if (sel.kind === "landmark" && data.kind === "landmark" && data.key === sel.key) return child;
    if (
      sel.kind === "bend" &&
      data.kind === "bend" &&
      data.branch === sel.branch &&
      data.index === sel.index
    ) {
      return child;
    }
  }
  return null;
}

function curveFrom(pts: Vec3[]): THREE.Curve<THREE.Vector3> {
  const v = pts.map((p) => new THREE.Vector3(...p));
  if (v.length === 2) return new THREE.LineCurve3(v[0]!, v[1]!);
  return new THREE.CatmullRomCurve3(v, false, "centripetal", 0.5);
}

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
    const mix =
      taperEase === "smootherstep" ? t * t * t * (t * (t * 6 - 15) + 10) : t * t * (3 - 2 * t);
    const radius = THREE.MathUtils.lerp(radiusStart, radiusEnd, mix);
    for (let j = 0; j <= radialSegments; j++) {
      const v = j / radialSegments;
      const angle = v * Math.PI * 2;
      const sin = Math.sin(angle);
      const cos = -Math.cos(angle);
      normal.set(cos * N.x + sin * B.x, cos * N.y + sin * B.y, cos * N.z + sin * B.z).normalize();
      vertex.copy(p).addScaledVector(normal, radius);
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

function isTerminalBranch(branch: { id: string; name: string }): boolean {
  return (
    branch.id === "purkinjeL" ||
    branch.id === "purkinjeR" ||
    branch.id === "accessory" ||
    branch.id === "accessoryR"
  );
}

function clearGroup(group: THREE.Group): void {
  while (group.children.length) {
    const child = group.children[0]!;
    group.remove(child);
    if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
      child.geometry.dispose();
      const mat = child.material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat.dispose();
    }
  }
}

function rebuildAll(): void {
  rebuildGraphics(true);
  refreshUi();
}

function rebuildTubes(): void {
  clearGroup(tubesG);
  clearGroup(polyG);
  layout.branches.forEach((branch, bi) => {
    if (groupHidden(branch.id)) return;
    const visible = !soloEl.checked || bi === selectedBranch;
    const pts = resolveBranchPoints(layout, branch);
    if (pts.length < 2) return;
    const color = SEGMENT_HEX[branch.id] ?? 0xcccccc;
    // Same drawn path as the teaching page; handles stay on the authored points
    const drawn = organicBranchPoints(layout, branch);
    const curve = curveFrom(drawn);
    const terminal = isTerminalBranch(branch);
    const r0 = Math.max(0.0012, branch.radiusStart);
    const r1 = Math.max(0.0007, branch.radiusEnd);
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.35,
      metalness: 0.08,
      emissive: color,
      emissiveIntensity: bi === selectedBranch ? 0.45 : 0.12,
      transparent: true,
      opacity: visible ? (bi === selectedBranch ? 1 : 0.55) : 0.04,
    });
    const tube = new THREE.Mesh(
      createTaperedTubeGeometry(
        curve,
        Math.max(36, pts.length * 12, Math.min(140, drawn.length * 6)),
        r0,
        r1,
        8,
        terminal ? "smootherstep" : "smoothstep",
      ),
      mat,
    );
    tube.userData.branch = bi;
    tubesG.add(tube);
    if (terminal && r1 < r0 * 0.85) {
      const tip = pts[pts.length - 1]!;
      const cap = new THREE.Mesh(new THREE.SphereGeometry(r1 * 1.15, 10, 8), mat.clone());
      cap.position.set(tip[0], tip[1], tip[2]);
      cap.userData.branch = bi;
      cap.raycast = () => {};
      tubesG.add(cap);
    }

    const poly = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(...p))),
      new THREE.LineBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: visible && bi === selectedBranch ? 0.35 : 0,
      }),
    );
    poly.raycast = () => {};
    polyG.add(poly);
  });
}

function syncSiblingHandles(): void {
  for (const child of handlesG.children) {
    if (child === dragMesh) continue;
    const data = child.userData as HandleUser;
    const p = handleWorld(data);
    if (p) child.position.set(...p);
  }
}

function handleWorld(data: HandleUser): Vec3 | null {
  if (data.kind === "landmark" && data.key) return layout.landmarks[data.key] ?? null;
  if (data.kind === "bend" && data.branch != null && data.index != null) {
    const branch = layout.branches[data.branch];
    if (!branch) return null;
    const pts = resolveBranchPoints(layout, branch);
    return pts[data.index] ?? null;
  }
  return null;
}

function rebuildGraphics(lists: boolean): void {
  rebuildTubes();
  clearGroup(handlesG);

  layout.branches.forEach((branch, bi) => {
    if (groupHidden(branch.id)) return;
    const visible = !soloEl.checked || bi === selectedBranch;
    const pts = resolveBranchPoints(layout, branch);
    if (pts.length < 2) return;
    if (allBendsEl.checked || bi === selectedBranch) {
      branch.points.forEach((ref, pi) => addHandle(ref, pts[pi]!, bi, pi, visible));
    }
  });

  for (const key of Object.keys(layout.landmarks)) {
    const used = landmarkUsedBySelected(key);
    if (!allNodesEl.checked && !MAJOR_SET.has(key) && !used) continue;
    if (handleExists("landmark", key)) continue;
    addLandmarkHandle(key, layout.landmarks[key]!, true);
  }

  if (lists) fillLists();
  syncXyz();
}

function handleExists(kind: HandleKind, key: string): boolean {
  return handlesG.children.some((c) => {
    const data = c.userData as HandleUser;
    return data.kind === kind && data.key === key;
  });
}

function landmarkUsedBySelected(key: string): boolean {
  const branch = layout.branches[selectedBranch];
  return !!branch?.points.some((p) => "landmark" in p && p.landmark === key);
}

function addHandle(ref: PointRef, p: Vec3, branch: number, index: number, visible: boolean): void {
  if ("landmark" in ref) {
    addLandmarkHandle(ref.landmark, p, visible);
    return;
  }
  const isSel =
    selected?.kind === "bend" && selected.branch === branch && selected.index === index;
  const mesh = new THREE.Mesh(
    handleGeo,
    new THREE.MeshStandardMaterial({
      color: isSel ? 0xfff4c2 : 0xe8eef2,
      emissive: isSel ? 0xffcc66 : 0x8899aa,
      emissiveIntensity: isSel ? 0.8 : 0.2,
      roughness: 0.4,
    }),
  );
  mesh.position.set(...p);
  mesh.scale.setScalar(isSel ? 0.038 : 0.028);
  mesh.visible = visible;
  mesh.userData = { kind: "bend", branch, index } satisfies HandleUser;
  handlesG.add(mesh);
}

function addLandmarkHandle(key: string, p: Vec3, visible: boolean): void {
  if (handleExists("landmark", key)) {
    const existing = findHandleMesh({ kind: "landmark", key });
    if (existing) existing.visible = existing.visible || visible;
    return;
  }
  const major = MAJOR_SET.has(key);
  const isSel = selected?.kind === "landmark" && selected.key === key;
  const mesh = new THREE.Mesh(
    handleGeo,
    new THREE.MeshStandardMaterial({
      color: isSel ? 0xffe08a : major ? 0xf0c040 : 0xd4b060,
      emissive: isSel ? 0xffc040 : 0xaa8020,
      emissiveIntensity: isSel ? 0.9 : 0.25,
      roughness: 0.35,
    }),
  );
  mesh.position.set(...p);
  mesh.scale.setScalar(isSel ? 0.055 : major ? 0.044 : 0.032);
  mesh.visible = visible;
  mesh.userData = { kind: "landmark", key } satisfies HandleUser;
  handlesG.add(mesh);
}

function fillLists(): void {
  landmarkList.replaceChildren();
  const keys = Object.keys(layout.landmarks).sort((a, b) => {
    const am = MAJOR_SET.has(a) ? 0 : 1;
    const bm = MAJOR_SET.has(b) ? 0 : 1;
    if (am !== bm) return am - bm;
    return landmarkLabel(a, layout).localeCompare(landmarkLabel(b, layout));
  });
  for (const key of keys) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = landmarkLabel(key, layout);
    btn.title = key;
    btn.className = selected?.kind === "landmark" && selected.key === key ? "active" : "";
    btn.addEventListener("click", () => {
      if (connectMode) {
        joinLandmark(key);
        return;
      }
      selected = { kind: "landmark", key };
      rebuildGraphics(true);
      refreshUi();
    });
    landmarkList.append(btn);
  }

  branchList.replaceChildren();
  let lastId = "";
  layout.branches.forEach((branch, i) => {
    if (groupHidden(branch.id)) return;
    if (branch.id !== lastId) {
      lastId = branch.id;
      const label = document.createElement("div");
      label.className = "muted";
      label.style.marginTop = "0.35rem";
      label.textContent = branch.id;
      branchList.append(label);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.background = `#${(SEGMENT_HEX[branch.id] ?? 0xcccccc).toString(16).padStart(6, "0")}`;
    btn.append(swatch, document.createTextNode(branch.name));
    btn.className = i === selectedBranch ? "active" : "";
    btn.addEventListener("click", () => {
      selectedBranch = i;
      selected = { kind: "bend", branch: i, index: 0 };
      rebuildGraphics(true);
      refreshUi();
    });
    branchList.append(btn);
  });
}

function refreshUi(): void {
  const branch = layout.branches[selectedBranch];
  const summary = topologySummary();
  topologyEl.textContent = summary;
  topologyEl.classList.toggle("bad", summary.includes("↛"));
  if (selected?.kind === "landmark" && selected.key) {
    const uses = layout.branches.filter((b) =>
      b.points.some((p) => "landmark" in p && p.landmark === selected!.key),
    ).length;
    selName.textContent = `${landmarkLabel(selected.key, layout)} · ${uses} branch${uses === 1 ? "" : "es"}`;
    nodeNameEl.value = landmarkLabel(selected.key, layout);
  } else if (selected?.kind === "bend" && branch && selected.index != null) {
    const slot = branch.points[selected.index];
    const kind =
      slot && "landmark" in slot ? landmarkLabel(slot.landmark, layout) : `bend ${selected.index}`;
    selName.textContent = `${branch.name} · ${kind}`;
    nodeNameEl.value = slot && "landmark" in slot ? landmarkLabel(slot.landmark, layout) : branch.name;
  } else {
    selName.textContent = branch?.name ?? "Nothing selected";
    nodeNameEl.value = branch?.name ?? "";
  }
  fillLists();
  syncXyz();
}

function syncXyz(): void {
  const p = selectedWorld();
  const enabled = !!p;
  pxIn.disabled = pyIn.disabled = pzIn.disabled = !enabled;
  if (!p) return;
  pxIn.value = p[0].toFixed(3);
  pyIn.value = p[1].toFixed(3);
  pzIn.value = p[2].toFixed(3);
}

function downloadJson(): void {
  const blob = new Blob([JSON.stringify(layout, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "conduction-layout.json";
  a.click();
  URL.revokeObjectURL(a.href);
}

function landmarksAsTs(data: ConductionLayout): string {
  const lines = Object.entries(data.landmarks).map(([key, p]) => {
    const n = (v: number) => (Math.abs(v) < 0.0005 ? "0" : v.toFixed(3));
    return `  ${key}: [${n(p[0])}, ${n(p[1])}, ${n(p[2])}],`;
  });
  return `const landmarks = {\n${lines.join("\n")}\n};\n`;
}

function flash(msg: string): void {
  selName.textContent = msg;
}

function dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function distToSeg(p: Vec3, a: Vec3, b: Vec3): number {
  const ab: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ap: Vec3 = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
  const ab2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2] || 1;
  let t = (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / ab2;
  t = Math.max(0, Math.min(1, t));
  const q: Vec3 = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
  return dist(p, q);
}
