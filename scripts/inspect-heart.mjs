import fs from "fs";

const h = JSON.parse(fs.readFileSync("src/data/heart.json", "utf8"));

function stats(id) {
  const p = h.parts.find((x) => x.id === id);
  const pos = p.positions;
  const n = pos.length / 3;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let sx = 0, sy = 0, sz = 0;
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    sx += x; sy += y; sz += z;
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], [x, y, z][k]);
      max[k] = Math.max(max[k], [x, y, z][k]);
    }
  }
  return { id, n, min, max, c: [sx / n, sy / n, sz / n] };
}

for (const id of ["lv", "rv", "la", "ra", "aorta", "pa"]) {
  const s = stats(id);
  console.log(
    s.id,
    "n", s.n,
    "c", s.c.map((v) => v.toFixed(3)).join(","),
    "min", s.min.map((v) => v.toFixed(3)).join(","),
    "max", s.max.map((v) => v.toFixed(3)).join(","),
  );
}

function cloud(id) {
  const p = h.parts.find((x) => x.id === id);
  return { pos: p.positions, idx: p.indices, n: p.positions.length / 3 };
}

function pick(id, score) {
  const { pos, n } = cloud(id);
  let best = -Infinity, bx, by, bz;
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const s = score(x, y, z);
    if (s > best) { best = s; bx = x; by = y; bz = z; }
  }
  return [bx, by, bz];
}

function fmt(p) {
  return p.map((v) => v.toFixed(3)).join("  ");
}

const ra = cloud("ra");
console.log("\n--- RA candidates (SVC-RA / SA) ---");
console.log("max Y (superior)     ", fmt(pick("ra", (x, y, z) => y)));
console.log("max Y -0.2z (post)   ", fmt(pick("ra", (x, y, z) => y - 0.2 * z)));
console.log("max Y -0.4z (post)   ", fmt(pick("ra", (x, y, z) => y - 0.4 * z)));
console.log("max Y -0.3x (lat)    ", fmt(pick("ra", (x, y, z) => y - 0.3 * x)));
console.log("SVC-like y-0.25x-0.35z", fmt(pick("ra", (x, y, z) => y - 0.25 * x - 0.35 * z)));
console.log("RAA-like y+0.5z      ", fmt(pick("ra", (x, y, z) => y + 0.5 * z)));
console.log("min X (most right)   ", fmt(pick("ra", (x, y, z) => -x)));
console.log("min Y (inferior RA)  ", fmt(pick("ra", (x, y, z) => -y)));
console.log("max Z (anterior RAA) ", fmt(pick("ra", (x, y, z) => z)));
console.log("min Z (posterior)    ", fmt(pick("ra", (x, y, z) => -z)));
console.log("max X (medial RA)    ", fmt(pick("ra", (x, y, z) => x)));

console.log("\n--- RA Y bands (lateral sulcus) ---");
for (const y0 of [0.65, 0.5, 0.35, 0.2, 0.05, -0.1, -0.3, -0.5]) {
  let best = Infinity, bp = null, count = 0;
  for (let i = 0; i < ra.n; i++) {
    const x = ra.pos[i * 3], y = ra.pos[i * 3 + 1], z = ra.pos[i * 3 + 2];
    if (Math.abs(y - y0) > 0.06) continue;
    count++;
    if (x < best) { best = x; bp = [x, y, z]; }
  }
  if (bp) console.log("y~", y0.toFixed(2), "lateral", fmt(bp), "n", count);
}

console.log("\n--- LV / RV extrema ---");
console.log("LV apex (min Y)      ", fmt(pick("lv", (x, y, z) => -y)));
console.log("LV left (max X)      ", fmt(pick("lv", (x, y, z) => x)));
console.log("LV anterior (max Z)  ", fmt(pick("lv", (x, y, z) => z)));
console.log("LV posterior (min Z) ", fmt(pick("lv", (x, y, z) => -z)));
console.log("LV base (max Y)      ", fmt(pick("lv", (x, y, z) => y)));
console.log("RV apex (min Y)      ", fmt(pick("rv", (x, y, z) => -y)));
console.log("RV right (min X)     ", fmt(pick("rv", (x, y, z) => -x)));
console.log("RV anterior (max Z)  ", fmt(pick("rv", (x, y, z) => z)));
console.log("RV base (max Y)      ", fmt(pick("rv", (x, y, z) => y)));

function nearest(id, p) {
  const { pos, n } = cloud(id);
  let best = Infinity, bx, by, bz;
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const d2 = (x - p[0]) ** 2 + (y - p[1]) ** 2 + (z - p[2]) ** 2;
    if (d2 < best) { best = d2; bx = x; by = y; bz = z; }
  }
  return { p: [bx, by, bz], d: Math.sqrt(best) };
}

console.log("\n--- Septal band (LV verts close to RV) ---");
const lv = cloud("lv");
const band = [];
for (let i = 0; i < lv.n; i++) {
  const p = [lv.pos[i * 3], lv.pos[i * 3 + 1], lv.pos[i * 3 + 2]];
  const rv = nearest("rv", p);
  if (rv.d < 0.22) band.push({ p, d: rv.d, mid: [(p[0] + rv.p[0]) / 2, (p[1] + rv.p[1]) / 2, (p[2] + rv.p[2]) / 2] });
}
console.log("septal pairs", band.length);
band.sort((a, b) => b.mid[1] - a.mid[1]);
console.log("crest (high Y)", fmt(band[0].mid), "d", band[0].d.toFixed(3));
console.log("apex  (low Y) ", fmt(band[band.length - 1].mid), "d", band[band.length - 1].d.toFixed(3));
const ys = band.map((b) => b.mid[1]);
const zs = band.map((b) => b.mid[2]);
const xs = band.map((b) => b.mid[0]);
console.log("septum X", Math.min(...xs).toFixed(3), "..", Math.max(...xs).toFixed(3));
console.log("septum Y", Math.min(...ys).toFixed(3), "..", Math.max(...ys).toFixed(3));
console.log("septum Z", Math.min(...zs).toFixed(3), "..", Math.max(...zs).toFixed(3));

console.log("\n--- LA ---");
console.log("LA superior", fmt(pick("la", (x, y, z) => y)));
console.log("LA left    ", fmt(pick("la", (x, y, z) => x)));
console.log("LA posterior", fmt(pick("la", (x, y, z) => -z)));
console.log("LA right   ", fmt(pick("la", (x, y, z) => -x)));
