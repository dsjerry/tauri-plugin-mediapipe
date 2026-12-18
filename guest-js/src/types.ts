import type { ErrorCode } from "./errors.js";

/** Models shipped by this plugin in v1. */
export type ModelName = "hand_landmarker" | "gesture_recognizer";
/** `GPU` uses WebGL; `CPU` uses the WASM path. GPU falls back to CPU automatically. */
export type Delegate = "GPU" | "CPU";

export interface Landmark {
  x: number;
  y: number;
  z: number;
}

/** One detected hand. `landmarks` are normalized to [0, 1] over the input frame. */
export interface HandLandmarks {
  /** `"Left"` or `"Right"` as seen in the (unmirrored) image. */
  handedness: string;
  handednessScore: number;
  /** 21 normalized landmarks (wrist, then 4 per finger). */
  landmarks: Landmark[];
  /** 21 landmarks in metres, origin at the hand's geometric centre. */
  worldLandmarks: Landmark[];
}

export interface Gesture {
  /** e.g. `"Thumb_Up"`, `"Victory"`, `"Pointing_Up"`, `"None"` */
  categoryName: string;
  score: number;
  /** Index into `hands`. */
  handIndex: number;
}

export interface HandResult {
  hands: HandLandmarks[];
}

export interface GestureResult extends HandResult {
  gestures: Gesture[];
}

export type ResultFor<K extends ModelName> = K extends "hand_landmarker" ? HandResult : GestureResult;

export type FrameSource =
  | HTMLVideoElement
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap
  | HTMLImageElement
  | ImageData
  | VideoFrame;

export interface CreateTaskOptions {
  /** Max hands tracked per frame, 1–8. Default 1 for gesture, 2 for landmarks. */
  numHands?: number;
  /** Default `"GPU"`. */
  delegate?: Delegate;
  /** Minimum hand-detection confidence (0–1). MediaPipe default is 0.5. */
  minHandDetectionConfidence?: number;
  /** Minimum hand-presence confidence (0–1). MediaPipe default is 0.5. */
  minHandPresenceConfidence?: number;
  /** Minimum tracking confidence for VIDEO mode (0–1). MediaPipe default is 0.5. */
  minTrackingConfidence?: number;
  /**
   * Run one dummy frame after creation so the first real frame is fast.
   * GPU delegate compiles shaders here (~7 s cold on first app launch, ~150 ms afterwards).
   * Default `true`. Must be a boolean; any other value rejects with `MP_INVALID_ARGUMENT`.
   */
  warmup?: boolean;
  /**
   * Keep the model bytes in memory after the first load so later tasks of the
   * same model skip the IPC read (~8 MB per model). Default `true`; set `false`
   * to save memory when creating tasks of many models. Must be a boolean; any
   * other value rejects with `MP_INVALID_ARGUMENT`.
   */
  cacheModelBytes?: boolean;
}

export interface Task<K extends ModelName = ModelName> {
  readonly id: string;
  readonly kind: K;
  readonly delegate: Delegate;
  /** Hands the task was created to track. */
  readonly numHands: number;
  /** Time the warm-up frame took, 0 when skipped. */
  readonly warmupMs: number;
  readonly closed: boolean;
}

export interface DownloadProgress {
  name: ModelName;
  received: number;
  /** 0 when the server did not send Content-Length. */
  total: number;
}

export interface ModelStatus {
  name: ModelName;
  status: "cached" | "downloaded";
  /** Where the bytes came from when downloaded: this repo's release or the official bucket. */
  source: "release" | "official" | null;
  path: string;
  size: number;
}

/** One entry of the model manifest plus its cache state. */
export interface ModelEntry {
  name: ModelName;
  file: string;
  sha256: string;
  expectedSize: number;
  cached: boolean;
  actualSize: number | null;
  path: string;
  /** Why an uncached model is unavailable: `MP_MODEL_MISSING` or `MP_MODEL_CORRUPT`. */
  error: ErrorCode | null;
}

export interface RemoveModelResult {
  name: ModelName;
  removed: boolean;
  path: string;
}

export interface InitInfo {
  /** Rust crate version, handy for diagnostics. */
  version: string;
  /** Absolute path of the model cache directory. */
  modelsDir: string;
  /** Models already present and verified. */
  cached: ModelName[];
  /** Manifest + cache status for every known model. */
  models: ModelEntry[];
}

export interface EnsureModelOptions {
  /** Default `true`. Requires the `mediapipe:allow-download` permission. */
  download?: boolean;
  onProgress?: (p: DownloadProgress) => void;
}

export interface DownloadModelOptions {
  onProgress?: (p: DownloadProgress) => void;
}

export interface InitOptions {
  /**
   * Base URL holding `vision_wasm_internal.{js,wasm}` and
   * `vision_wasm_nosimd_internal.{js,wasm}`. Defaults to the copies shipped
   * inside this package, resolved relative to the module — which is what
   * Vite/rollup turn into static assets in production builds.
   */
  wasmBasePath?: string;
}

export interface StartStreamOptions {
  /** Called when a frame throws; the stream stops afterwards. */
  onError?: (e: unknown) => void;
  /**
   * Caps the processing rate in frames per second by skipping frames between
   * intervals (the latest frame is used once the interval elapses). Default:
   * unlimited. Must be a positive finite number.
   */
  maxFps?: number;
  /**
   * Stops the stream when aborted. If the signal is already aborted,
   * `startStream` rejects with `MP_INVALID_ARGUMENT`.
   */
  signal?: AbortSignal;
}
