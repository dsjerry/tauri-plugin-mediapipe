import type { ErrorCode, MediaPipeError } from "./errors.js";

/** Models in the plugin manifest. */
export type ModelName =
  | "hand_landmarker"
  | "gesture_recognizer"
  | "pose_landmarker"
  | "face_detector"
  | "face_landmarker";
/** `GPU` uses WebGL; `CPU` uses the WASM path. GPU falls back to CPU automatically. */
export type Delegate = "GPU" | "CPU";

export interface Landmark {
  x: number;
  y: number;
  z: number;
  /**
   * Likelihood of the landmark being visible in the image, when the task
   * produces it (pose and face landmark tasks). Hand results omit this key
   * when MediaPipe does not provide it.
   */
  visibility?: number;
  /** Likelihood of the landmark being present, when MediaPipe produces it (pose tasks). */
  presence?: number;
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

/** One detected pose: 33 normalized landmarks plus 33 world landmarks. */
export interface Pose {
  landmarks: Landmark[];
  worldLandmarks: Landmark[];
}

export interface PoseResult {
  poses: Pose[];
}

/** Pixel-space bounding box copied from MediaPipe's detection result. */
export interface BoundingBox {
  originX: number;
  originY: number;
  width: number;
  height: number;
  /** Clockwise rotation in degrees, present when MediaPipe reports it. */
  angle?: number;
}

/** One classification category (face detector, and future detection/classifier tasks). */
export interface Category {
  index: number;
  categoryName: string;
  /** Present when MediaPipe provides a non-empty translated display name. */
  displayName?: string;
  score: number;
}

/** One detected object (face detector). */
export interface Detection {
  boundingBox: BoundingBox;
  categories: Category[];
  /**
   * Normalized keypoints (e.g. eyes, ears, mouth for the face detector).
   * MediaPipe keypoints are 2D, so `z` is `0`; `visibility`/`presence` are
   * kept when present.
   */
  keypoints: Landmark[];
}

export interface DetectionResult {
  detections: Detection[];
}

/** One blendshape score (e.g. `jawOpen`). */
export interface Blendshape {
  categoryName: string;
  score: number;
  index: number;
}

/** One detected face. */
export interface Face {
  /** 478 normalized landmarks. */
  landmarks: Landmark[];
  /** 52 blendshapes; omitted when `outputFaceBlendshapes` is `false`. */
  blendshapes?: Blendshape[];
  /**
   * 16 numbers copied verbatim from MediaPipe's `Matrix.data` (4×4 flattened in
   * MediaPipe's own order; not transposed or reordered). Omitted when
   * `outputFacialTransformationMatrixes` is `false`.
   */
  transformationMatrix?: number[];
}

export interface FaceResult {
  faces: Face[];
}

export type ResultFor<K extends ModelName> = K extends "hand_landmarker"
  ? HandResult
  : K extends "gesture_recognizer"
    ? GestureResult
    : K extends "pose_landmarker"
      ? PoseResult
      : K extends "face_detector"
        ? DetectionResult
        : K extends "face_landmarker"
          ? FaceResult
          : never;

export type FrameSource =
  | HTMLVideoElement
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap
  | HTMLImageElement
  | ImageData
  | VideoFrame;

/**
 * Options for `createTask`. Options apply per task kind; valid options that a
 * kind does not use are ignored (documented below). Any supplied option with
 * an invalid type or range rejects with `MP_INVALID_ARGUMENT`.
 */
export interface CreateTaskOptions {
  /** Default `"GPU"`. */
  delegate?: Delegate;
  /**
   * Minimum tracking confidence for VIDEO mode (0–1, MediaPipe default 0.5).
   * Used by hand, gesture, pose and face-landmarker tasks.
   */
  minTrackingConfidence?: number;
  /**
   * Max hands tracked per frame, integer 1–8. Used by `hand_landmarker`
   * (default 2) and `gesture_recognizer` (default 1).
   */
  numHands?: number;
  /** Minimum hand-detection confidence (0–1). Used by hand/gesture tasks. */
  minHandDetectionConfidence?: number;
  /** Minimum hand-presence confidence (0–1). Used by hand/gesture tasks. */
  minHandPresenceConfidence?: number;
  /**
   * Max poses tracked per frame, integer 1–8. Default 1. Used by
   * `pose_landmarker`.
   */
  numPoses?: number;
  /** Minimum pose-detection confidence (0–1). Used by `pose_landmarker`. */
  minPoseDetectionConfidence?: number;
  /** Minimum pose-presence confidence (0–1). Used by `pose_landmarker`. */
  minPosePresenceConfidence?: number;
  /**
   * Minimum face-detection confidence (0–1). Used by `face_detector`
   * (mapped to MediaPipe `minDetectionConfidence`) and `face_landmarker`.
   */
  minFaceDetectionConfidence?: number;
  /**
   * NMS overlap threshold for faces (0–1). Used by `face_detector` (mapped to
   * MediaPipe `minSuppressionThreshold`).
   */
  minFaceSuppressionThreshold?: number;
  /**
   * Max faces detected per frame, integer 1–8. Default 1. Used by
   * `face_landmarker`.
   */
  numFaces?: number;
  /** Minimum face-presence confidence (0–1). Used by `face_landmarker`. */
  minFacePresenceConfidence?: number;
  /**
   * Whether `face_landmarker` returns blendshapes. Default `true`; `false`
   * omits `Face.blendshapes` from results.
   */
  outputFaceBlendshapes?: boolean;
  /**
   * Whether `face_landmarker` returns a 4×4 facial transformation matrix per
   * face. Default `true`; `false` omits `Face.transformationMatrix`.
   */
  outputFacialTransformationMatrixes?: boolean;
  /**
   * Run one dummy frame after creation so the first real frame is fast.
   * GPU delegate compiles shaders here (~7 s cold on first app launch, ~150 ms afterwards).
   * Default `true`. Must be a boolean; any other value rejects with `MP_INVALID_ARGUMENT`.
   */
  warmup?: boolean;
  /**
   * Keep the model bytes in memory after the first load so later tasks of the
   * same model skip the IPC read. Default `true`; set `false` to save memory
   * when creating tasks of many models. Must be a boolean; any other value
   * rejects with `MP_INVALID_ARGUMENT`.
   */
  cacheModelBytes?: boolean;
  /**
   * Model bytes to use directly, skipping the `read_model` IPC call and the
   * local disk cache. Useful for offline bundled models or custom `.task`
   * files without writing them to the cache. Must be a non-empty `Uint8Array`
   * and still requires the matching task `kind`; any other value rejects with
   * `MP_INVALID_ARGUMENT`. When supplied it takes precedence over
   * `cacheModelBytes` and is never stored in the in-memory model-byte cache.
   */
  modelBytes?: Uint8Array;
}

/**
 * Options that can be changed on a live task with `updateTask`. Only
 * MediaPipe options that can be applied with `setOptions(partial)` without
 * reloading the model or switching running mode are included: `delegate`,
 * `warmup`, `cacheModelBytes` and `modelBytes` are create-only.
 *
 * Validation matches `CreateTaskOptions`: counts are integers 1–8,
 * confidence thresholds are finite numbers in 0–1, and boolean switches must
 * be booleans; anything else rejects with `MP_INVALID_ARGUMENT`. Options a
 * task kind does not use are ignored, as in `createTask`.
 */
export interface UpdateTaskOptions {
  /** Max hands tracked per frame, integer 1–8. Used by hand/gesture tasks. */
  numHands?: number;
  /** Minimum hand-detection confidence (0–1). Used by hand/gesture tasks. */
  minHandDetectionConfidence?: number;
  /** Minimum hand-presence confidence (0–1). Used by hand/gesture tasks. */
  minHandPresenceConfidence?: number;
  /** Minimum tracking confidence for VIDEO mode (0–1). Used by hand/gesture/pose/face-landmarker tasks. */
  minTrackingConfidence?: number;
  /** Max poses tracked per frame, integer 1–8. Used by `pose_landmarker`. */
  numPoses?: number;
  /** Minimum pose-detection confidence (0–1). Used by `pose_landmarker`. */
  minPoseDetectionConfidence?: number;
  /** Minimum pose-presence confidence (0–1). Used by `pose_landmarker`. */
  minPosePresenceConfidence?: number;
  /** Max faces detected per frame, integer 1–8. Used by `face_landmarker`. */
  numFaces?: number;
  /**
   * Minimum face-detection confidence (0–1). Used by `face_detector` (mapped
   * to MediaPipe `minDetectionConfidence`) and `face_landmarker`.
   */
  minFaceDetectionConfidence?: number;
  /** Minimum face-presence confidence (0–1). Used by `face_landmarker`. */
  minFacePresenceConfidence?: number;
  /**
   * NMS overlap threshold for faces (0–1). Used by `face_detector` (mapped to
   * MediaPipe `minSuppressionThreshold`).
   */
  minFaceSuppressionThreshold?: number;
  /** Whether `face_landmarker` returns blendshapes. Used by `face_landmarker`. */
  outputFaceBlendshapes?: boolean;
  /** Whether `face_landmarker` returns facial transformation matrices. Used by `face_landmarker`. */
  outputFacialTransformationMatrixes?: boolean;
}

export interface Task<K extends ModelName = ModelName> {
  readonly id: string;
  readonly kind: K;
  readonly delegate: Delegate;
  /** Hands the task was created to track; `0` for tasks that do not track hands (pose/face). */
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
  /** Where the bytes came from when downloaded: currently always the official MediaPipe bucket. */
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

/** Result of importing a locally bundled manifest model file into the cache. */
export interface ImportResult {
  name: ModelName;
  /** Final path of the verified model file in the cache directory. */
  path: string;
  /** Size in bytes of the imported model. */
  size: number;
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

/**
 * Snapshot of a stream's runtime counters. `frames` counts frames that were
 * processed and delivered, `skippedFrames` counts animation ticks skipped
 * because there was no new frame, because of `maxFps`, because the stream was
 * paused, plus iterator results dropped by `latestOnly` / the buffer cap.
 * `fps` is the number of processed frames in the last ~1 s window;
 * `avgProcessingMs` / `lastProcessingMs` are measured around `detectVideo`
 * (`lastProcessingMs` is `0` before the first frame); `lastResultAt` is the
 * `performance.now()` time of the last successful result (`null` before one);
 * `lastError` is the last frame/callback error, if the stream failed.
 */
export interface StreamStats {
  frames: number;
  skippedFrames: number;
  fps: number;
  avgProcessingMs: number;
  lastProcessingMs: number;
  lastResultAt: number | null;
  paused: boolean;
  lastError: MediaPipeError | null;
}

export interface StreamFramesOptions {
  /** Caps the processing rate in frames per second. Must be a positive finite number. */
  maxFps?: number;
  /** Aborting ends the iterator normally (done, no error). A pre-aborted signal never starts the stream. */
  signal?: AbortSignal;
  /**
   * Default `true`: if the consumer is slower than the stream, only the latest
   * unread result is kept; older unread results are dropped and counted in
   * `skippedFrames`. Set `false` to buffer results in order, up to 64 frames
   * (the oldest is dropped and counted in `skippedFrames` beyond that).
   */
  latestOnly?: boolean;
}

/** One item yielded by `streamFrames`. `frameIndex` is 0-based and counts processed frames. */
export interface FrameResult<K extends ModelName> {
  result: ResultFor<K>;
  /** Task-wide monotonic timestamp (ms) passed to `detectVideo`. */
  timestampMs: number;
  frameIndex: number;
  processingMs: number;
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
