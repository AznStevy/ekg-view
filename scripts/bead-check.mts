/**
 * Headless check of His–Purkinje bead handoff: one bead per fibre, daughters start
 * when the parent bead reaches the takeoff, no tip linger.
 *
 *   npx esbuild scripts/bead-check.mts --bundle --platform=node --format=esm \
 *     --outfile=node_modules/.cache/bead-check.mjs --log-level=warning
 *   node node_modules/.cache/bead-check.mjs [finding]
 */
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

const finding = process.argv[2] ?? "nsr";
const sys = createConductionSystem("anatomic");
const HPS = new Set(["his", "rbb", "lbb", "lbba", "lbbp", "purkinjeL", "purkinjeR"]);

type Seen = { first: number; last: number; uFirst: number; uLast: number };
const seen = new Map<string, Seen>();
const steps = 2000;
for (let i = 0; i <= steps; i++) {
  const t = i / steps;
  const mark = t < 0.16 ? "P" : t < 0.245 ? "PR" : t < 0.5 ? "QRS" : t < 0.56 ? "ST" : "T";
  const fronts = sys.getActiveFronts({ tCycle: t, finding, mark, active: [], cycleSec: 0.86 });
  const perFibre = new Map<string, number>();
  for (const f of fronts) {
    if (!HPS.has(f.id)) continue;
    const k = `${f.id}:${f.curveIndex}`;
    perFibre.set(k, (perFibre.get(k) ?? 0) + 1);
    const s = seen.get(k);
    const u = f.progress;
    if (!s) seen.set(k, { first: t, last: t, uFirst: u, uLast: u });
    else {
      s.last = t;
      s.uLast = u;
    }
  }
  for (const [k, n] of perFibre) if (n > 1) console.log(`DUPLICATE ${k} x${n} at t=${t.toFixed(3)}`);
}

const rows = [...seen.entries()].sort((a, b) => a[1].first - b[1].first);
for (const [k, s] of rows) {
  console.log(
    `${k.padEnd(14)} ${s.first.toFixed(3)} → ${s.last.toFixed(3)}  (${((s.last - s.first) * 860).toFixed(0)} ms)`,
  );
}
