/**
 * Task registry. All MediaPipe objects live here; the public API only hands out `Task` handles.
 * Everything runs inside the WebView — no IPC on the per-frame path.
 */
import { invoke } from "@tauri-apps/api/core";
import { GestureRecognizer, HandLandmarker } from "@mediapipe/tasks-vision";

import { ErrorCodes, MediaPipeError, toMediaPipeError } from "./errors.js";
import type {
  CreateTaskOptions,
  Delegate,
  FrameSource,
  GestureResult,
  HandLandmarks,
  HandResult,
  Landmark,
  ModelName,
  ModelStatus,
  ResultFor,
} from "./types.js";

type AnyTask = HandLandmarker | GestureRecognizer;

export interface Entry {
  task: AnyTask;
  mode: "IMAGE" | "VIDEO";
  delegate: Delegate;
  closed: boolean;
}

/** What `createFromOptions` needs: two URLs the loader script is fetched from. */
interface Fileset {
  wasmLoaderPath: string;
  wasmBinaryPath: string;
}

const tasks = new Map<string, Entry>();
const closedIds = new Set<string>();

/** Per-model byte cache: one IPC read per model per process. Trades ~8 MB of
 * memory for zero IPC on later tasks; disable per task via `cacheModelBytes`. */
const modelBytesCache = new Map<ModelName, Uint8Array>();

let fileset: Fileset | null = null;
let initPromise: Promise<void> | null = null;
let lastInit: InitInfoLike = { version: "", modelsDir: "", cached: [] };

export const PROGRESS_EVENT = "mediapipe://model-progress";

interface InitInfoLike {
  version: string;
  modelsDir: string;
  cached: ModelName[];
}

export function isInitialized(): boolean {
  return fileset !== null;
}

export function assertInitialized(): void {
  if (!fileset) throw new MediaPipeError(ErrorCodes.NOT_INITIALIZED, "call init() before using the plugin");
}

/** Resolves the WASM runtime shipped in this package. */
function defaultFileset(): Fileset {
  return {
    wasmLoaderPath: new URL("./wasm/vision_wasm_internal.js", import.meta.url).href,
    wasmBinaryPath: new URL("./wasm/vision_wasm_internal.wasm", import.meta.url).href,
  };
}

export async function initialize(wasmBasePath?: string): Promise<InitInfoLike> {
  if (initPromise) return initPromise.then(() => lastInit);
  initPromise = (async () => {
    const info = await invoke<InitInfoLike>("plugin:mediapipe|init");
    try {
      fileset = wasmBasePath
        ? { wasmLoaderPath: `${wasmBasePath}/vision_wasm_internal.js`, wasmBinaryPath: `${wasmBasePath}/vision_wasm_internal.wasm` }
        : defaultFileset();
    } catch (e) {
      throw new MediaPipeError(ErrorCodes.INIT_FAILED, toMediaPipeError(e).message);
    }
    lastInit = info;
  })().catch((e) => {
    // A failed init must not poison every later call: drop the rejected
    // promise so the next init() can retry. The original error passes through.
    initPromise = null;
    throw e;
  });
  return initPromise.then(() => lastInit);
}

export function ensureModelLocal(name: ModelName): Promise<ModelStatus> {
  return invoke<ModelStatus>("plugin:mediapipe|ensure_model", { name });
}

export function downloadModel(name: ModelName): Promise<ModelStatus> {
  return invoke<ModelStatus>("plugin:mediapipe|download_model", { name }).then((status) => {
    // Cached bytes may predate the fresh download on disk.
    modelBytesCache.delete(name);
    return status;
  });
}

export async function readModelBytes(name: ModelName): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>("plugin:mediapipe|read_model", { name });
  return new Uint8Array(buf);
}

/** Model bytes with the per-model cache applied; the second task of the same
 * model skips the IPC round-trip entirely. */
async function cachedModelBytes(name: ModelName, useCache: boolean): Promise<Uint8Array> {
  const hit = useCache ? modelBytesCache.get(name) : undefined;
  if (hit) return hit;
  const bytes = await readModelBytes(name);
  if (useCache) modelBytesCache.set(name, bytes);
  return bytes;
}

export function getEntry(taskId: string): Entry {
  const entry = tasks.get(taskId);
  if (!entry) {
    throw new MediaPipeError(
      closedIds.has(taskId) ? ErrorCodes.TASK_CLOSED : ErrorCodes.TASK_NOT_FOUND,
      `task ${taskId} ${closedIds.has(taskId) ? "was closed" : "does not exist"}`,
    );
  }
  return entry;
}

function warmupFrame(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#808080";
  ctx.fillRect(0, 0, 64, 64);
  return c;
}

export async function createEntry<K extends ModelName>(
  kind: K,
  opts: CreateTaskOptions,
): Promise<{ id: string; entry: Entry; warmupMs: number }> {
  assertInitialized();
  let bytes: Uint8Array;
  try {
    bytes = await cachedModelBytes(kind, opts.cacheModelBytes !== false);
  } catch (e) {
    throw toMediaPipeError(e);
  }

  const numHands = opts.numHands ?? (kind === "gesture_recognizer" ? 1 : 2);
  const requested: Delegate = opts.delegate ?? "GPU";
  let delegate = requested;
  let task: AnyTask;
  try {
    task = await build(kind, bytes, delegate, numHands);
  } catch (e) {
    if (delegate === "GPU") {
      delegate = "CPU";
      try {
        task = await build(kind, bytes, delegate, numHands);
      } catch (e2) {
        throw new MediaPipeError(ErrorCodes.ENGINE_INIT_FAILED, toMediaPipeError(e2).message);
      }
    } else {
      throw new MediaPipeError(ErrorCodes.ENGINE_INIT_FAILED, toMediaPipeError(e).message);
    }
  }

  let warmupMs = 0;
  if (opts.warmup !== false) {
    const t0 = performance.now();
    try {
      if (kind === "hand_landmarker") (task as HandLandmarker).detect(warmupFrame());
      else (task as GestureRecognizer).recognize(warmupFrame());
    } catch {
      /* warm-up is best effort */
    }
    warmupMs = Math.round(performance.now() - t0);
  }

  const id = `${kind}-${Math.random().toString(36).slice(2, 10)}`;
  const entry: Entry = { task, mode: "IMAGE", delegate, closed: false };
  tasks.set(id, entry);
  return { id, entry, warmupMs };
}

async function build(kind: ModelName, bytes: Uint8Array, delegate: Delegate, numHands: number): Promise<AnyTask> {
  const baseOptions = { modelAssetBuffer: bytes, delegate };
  if (kind === "hand_landmarker") {
    return HandLandmarker.createFromOptions(fileset!, { baseOptions, runningMode: "IMAGE", numHands });
  }
  return GestureRecognizer.createFromOptions(fileset!, { baseOptions, runningMode: "IMAGE", numHands });
}

async function setMode(entry: Entry, mode: "IMAGE" | "VIDEO"): Promise<void> {
  if (entry.mode === mode) return;
  await (entry.task as HandLandmarker).setOptions({ runningMode: mode });
  entry.mode = mode;
}

/** Single frame, IMAGE mode. */
export async function detectOnce<K extends ModelName>(entry: Entry, frame: FrameSource): Promise<ResultFor<K>> {
  await setMode(entry, "IMAGE");
  if (entry.task instanceof HandLandmarker) {
    return mapHand(entry.task.detect(frame)) as ResultFor<K>;
  }
  return mapGesture((entry.task as GestureRecognizer).recognize(frame)) as ResultFor<K>;
}

/** One frame of a stream, VIDEO mode. `timestampMs` must increase monotonically. */
export function detectVideo<K extends ModelName>(entry: Entry, frame: FrameSource, timestampMs: number): ResultFor<K> {
  if (entry.mode !== "VIDEO") {
    throw new MediaPipeError(ErrorCodes.STREAM_NOT_RUNNING, "switch to VIDEO mode via setMode before detectForVideo");
  }
  if (entry.task instanceof HandLandmarker) {
    return mapHand(entry.task.detectForVideo(frame, timestampMs)) as ResultFor<K>;
  }
  return mapGesture((entry.task as GestureRecognizer).recognizeForVideo(frame, timestampMs)) as ResultFor<K>;
}

export async function prepareStream(entry: Entry): Promise<void> {
  await setMode(entry, "VIDEO");
}

export async function closeEntry(entry: Entry): Promise<void> {
  entry.closed = true;
  const id = [...tasks.entries()].find(([, e]) => e === entry)?.[0];
  if (id) {
    tasks.delete(id);
    closedIds.add(id);
  }
  try {
    entry.task.close();
  } catch {
    /* already closed */
  }
}

export async function closeAll(): Promise<void> {
  for (const entry of [...tasks.values()]) await closeEntry(entry);
}

/* ---- result mapping (keeps MediaPipe's own types from leaking) ---- */

interface MpCategory {
  categoryName: string;
  score: number;
}
interface MpLandmark {
  x: number;
  y: number;
  z: number;
}
interface MpHandResultLike {
  landmarks: MpLandmark[][];
  worldLandmarks: MpLandmark[][];
  handednesses?: MpCategory[][];
  handedness: MpCategory[][];
  gestures?: MpCategory[][];
}

function lm(l: MpLandmark): Landmark {
  return { x: l.x, y: l.y, z: l.z };
}

function mapHands(r: MpHandResultLike): HandLandmarks[] {
  const handed = r.handedness ?? r.handednesses ?? [];
  return r.landmarks.map((landmarks, i) => ({
    handedness: handed[i]?.[0]?.categoryName ?? "Unknown",
    handednessScore: handed[i]?.[0]?.score ?? 0,
    landmarks: landmarks.map(lm),
    worldLandmarks: (r.worldLandmarks[i] ?? []).map(lm),
  }));
}

function mapHand(r: MpHandResultLike): HandResult {
  return { hands: mapHands(r) };
}

function mapGesture(r: MpHandResultLike): GestureResult {
  const gestures: GestureResult["gestures"] = [];
  (r.gestures ?? []).forEach((cats, handIndex) => {
    for (const c of cats) gestures.push({ categoryName: c.categoryName, score: c.score, handIndex });
  });
  return { ...mapHand(r), gestures };
}
