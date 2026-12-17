/// <reference lib="webworker" />
/**
 * Runs the OpenECG frame model off the main thread. The runtime (~14 MB wasm) and the
 * model (~5 MB) are only fetched when the first upload asks for segmentation.
 */
import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { MODEL_LEN, segmentSignal, type Labels } from "./ecgSegmentCore";

export type SegmentRequest = {
  id: number;
  /** Absolute URL of the .onnx file. */
  modelUrl: string;
  strips: { signal: Float32Array; rateHz: number }[];
};

export type SegmentResponse =
  | { id: number; ok: true; marks: Uint8Array[] }
  | { id: number; ok: false; error: string };

let sessionPromise: Promise<ort.InferenceSession> | null = null;

function loadSession(modelUrl: string): Promise<ort.InferenceSession> {
  if (!sessionPromise) {
    // One thread: cross-origin isolation (needed for threads) is not available on static hosting.
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { wasm: wasmUrl };
    sessionPromise = fetch(modelUrl)
      .then((r) => {
        if (!r.ok) throw new Error(`model fetch failed (${r.status})`);
        return r.arrayBuffer();
      })
      .then((buf) =>
        ort.InferenceSession.create(new Uint8Array(buf), { executionProviders: ["wasm"] }),
      );
    sessionPromise.catch(() => {
      sessionPromise = null;
    });
  }
  return sessionPromise;
}

self.onmessage = async (ev: MessageEvent<SegmentRequest>) => {
  const { id, modelUrl, strips } = ev.data;
  try {
    const session = await loadSession(modelUrl);
    const infer = async (window: Float32Array): Promise<Labels> => {
      const out = await session.run({ x: new ort.Tensor("float32", window, [1, MODEL_LEN]) });
      return {
        frame: out.labels!.data as Uint8Array,
        beat: out.beats!.data as Uint8Array,
        rhythm: out.rhythm!.data as Uint8Array,
      };
    };
    const marks: Uint8Array[] = [];
    for (const s of strips) marks.push(await segmentSignal(s.signal, s.rateHz, infer));
    (self as DedicatedWorkerGlobalScope).postMessage({ id, ok: true, marks } satisfies SegmentResponse, {
      transfer: marks.map((m) => m.buffer),
    });
  } catch (err) {
    (self as DedicatedWorkerGlobalScope).postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies SegmentResponse);
  }
};
