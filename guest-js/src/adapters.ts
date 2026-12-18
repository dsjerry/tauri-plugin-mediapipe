/**
 * Per-task adapters: one object per `ModelName` owns option normalization, the
 * MediaPipe options/creation call, running-mode switching, warm-up, inference
 * and result mapping. `engine.ts` never branches on the task kind.
 */
import {
  FaceDetector,
  FaceLandmarker,
  GestureRecognizer,
  HandLandmarker,
  PoseLandmarker,
  type FaceDetectorOptions,
  type FaceLandmarkerOptions,
  type GestureRecognizerOptions,
  type HandLandmarkerOptions,
  type PoseLandmarkerOptions,
} from "@mediapipe/tasks-vision";

import { ErrorCodes, MediaPipeError } from "./errors.js";
import {
  mapDetectionResult,
  mapFaceResult,
  mapGestureResult,
  mapHandResult,
  mapPoseResult,
  type MpDetectionResultLike,
  type MpFaceResultLike,
  type MpHandResultLike,
  type MpPoseResultLike,
} from "./map.js";
import {
  MODEL_NAMES,
  MAX_NUM_FACES,
  MAX_NUM_HANDS,
  MAX_NUM_POSES,
  checkBoolean,
  checkUnitInterval,
  normalizeBoolean,
  normalizeCount,
  normalizeDelegate,
  normalizeNumHands,
} from "./validate.js";
import type {
  CreateTaskOptions,
  Delegate,
  FrameSource,
  ModelName,
  ResultFor,
  UpdateTaskOptions,
} from "./types.js";

export type AnyTask =
  | HandLandmarker
  | GestureRecognizer
  | PoseLandmarker
  | FaceDetector
  | FaceLandmarker;

export type RunningMode = "IMAGE" | "VIDEO";

/** Task-level options after validation and defaulting, stored on the Entry. */
export interface NormalizedTaskConfig {
  delegate: Delegate;
  /** Normalized hand count; `0` for tasks that do not track hands (pose/face). */
  numHands: number;
  minTrackingConfidence?: number;
  // hand_landmarker / gesture_recognizer
  minHandDetectionConfidence?: number;
  minHandPresenceConfidence?: number;
  // pose_landmarker
  numPoses?: number;
  minPoseDetectionConfidence?: number;
  minPosePresenceConfidence?: number;
  // face_detector / face_landmarker
  numFaces?: number;
  minFaceDetectionConfidence?: number;
  minFacePresenceConfidence?: number;
  minFaceSuppressionThreshold?: number;
  outputFaceBlendshapes?: boolean;
  outputFacialTransformationMatrixes?: boolean;
}

/**
 * Result of mapping a runtime update: `config` is the patch merged into
 * `Entry.config` after MediaPipe accepts the update, and `options` is the
 * partial options object passed to `task.setOptions()` (only keys that were
 * actually supplied, with MediaPipe's field names).
 */
export interface AdapterUpdate {
  config: Partial<NormalizedTaskConfig>;
  options: Record<string, unknown>;
}

/** Injectable subset of `@mediapipe/tasks-vision`'s fileset shape. */
export interface AdapterFileset {
  wasmLoaderPath: string;
  wasmBinaryPath: string;
}

export interface TaskAdapter<K extends ModelName = ModelName> {
  readonly kind: K;
  /** Validate task options and resolve this task kind's defaults. */
  normalizeOptions(opts: CreateTaskOptions): NormalizedTaskConfig;
  /** Build the complete MediaPipe options object (pure; no WASM touched). */
  createOptions(bytes: Uint8Array, config: NormalizedTaskConfig): unknown;
  /**
   * Validate and map the subset of options that can be changed at runtime to
   * a MediaPipe `setOptions(partial)` object (and the matching config patch).
   * Never includes `baseOptions`, `modelAssetBuffer` or `runningMode`.
   */
  updateOptions(update: UpdateTaskOptions): AdapterUpdate;
  /** Create the MediaPipe task from prebuilt options. */
  create(fileset: AdapterFileset, options: unknown): Promise<AnyTask>;
  /** Switch the MediaPipe running mode with this task's options shape. */
  setRunningMode(task: AnyTask, mode: RunningMode): Promise<void>;
  /** Run the best-effort warm-up inference on the dummy frame. */
  warmup(task: AnyTask, frame: FrameSource): void;
  detectImage(task: AnyTask, frame: FrameSource): ResultFor<K>;
  detectVideo(task: AnyTask, frame: FrameSource, timestampMs: number): ResultFor<K>;
  /** Pure result mapping, exposed for tests and symmetry with the engine. */
  mapResult(raw: unknown): ResultFor<K>;
}

function optionalUnit(name: string, value: number | undefined): number | undefined {
  checkUnitInterval(name, value);
  return value;
}

function baseOptions(bytes: Uint8Array, config: NormalizedTaskConfig) {
  return { modelAssetBuffer: bytes, delegate: config.delegate };
}

const handLandmarkerAdapter: TaskAdapter<"hand_landmarker"> = {
  kind: "hand_landmarker",
  normalizeOptions(opts) {
    const minHandDetectionConfidence = optionalUnit(
      "minHandDetectionConfidence",
      opts.minHandDetectionConfidence,
    );
    const minHandPresenceConfidence = optionalUnit(
      "minHandPresenceConfidence",
      opts.minHandPresenceConfidence,
    );
    const minTrackingConfidence = optionalUnit("minTrackingConfidence", opts.minTrackingConfidence);
    return {
      delegate: normalizeDelegate(opts.delegate),
      numHands: normalizeNumHands(opts.numHands, "hand_landmarker"),
      ...(minHandDetectionConfidence !== undefined && { minHandDetectionConfidence }),
      ...(minHandPresenceConfidence !== undefined && { minHandPresenceConfidence }),
      ...(minTrackingConfidence !== undefined && { minTrackingConfidence }),
    };
  },
  createOptions(bytes, config) {
    const options: HandLandmarkerOptions = {
      baseOptions: baseOptions(bytes, config),
      runningMode: "IMAGE",
      numHands: config.numHands,
      ...(config.minHandDetectionConfidence !== undefined && {
        minHandDetectionConfidence: config.minHandDetectionConfidence,
      }),
      ...(config.minHandPresenceConfidence !== undefined && {
        minHandPresenceConfidence: config.minHandPresenceConfidence,
      }),
      ...(config.minTrackingConfidence !== undefined && {
        minTrackingConfidence: config.minTrackingConfidence,
      }),
    };
    return options;
  },
  updateOptions(update) {
    const config: Partial<NormalizedTaskConfig> = {};
    const options: Record<string, unknown> = {};
    if (update.numHands !== undefined) {
      const numHands = normalizeCount("numHands", update.numHands, 2, MAX_NUM_HANDS);
      config.numHands = numHands;
      options.numHands = numHands;
    }
    if (update.minHandDetectionConfidence !== undefined) {
      checkUnitInterval("minHandDetectionConfidence", update.minHandDetectionConfidence);
      config.minHandDetectionConfidence = update.minHandDetectionConfidence;
      options.minHandDetectionConfidence = update.minHandDetectionConfidence;
    }
    if (update.minHandPresenceConfidence !== undefined) {
      checkUnitInterval("minHandPresenceConfidence", update.minHandPresenceConfidence);
      config.minHandPresenceConfidence = update.minHandPresenceConfidence;
      options.minHandPresenceConfidence = update.minHandPresenceConfidence;
    }
    if (update.minTrackingConfidence !== undefined) {
      checkUnitInterval("minTrackingConfidence", update.minTrackingConfidence);
      config.minTrackingConfidence = update.minTrackingConfidence;
      options.minTrackingConfidence = update.minTrackingConfidence;
    }
    return { config, options };
  },
  create(fileset, options) {
    return HandLandmarker.createFromOptions(fileset, options as HandLandmarkerOptions);
  },
  async setRunningMode(task, mode) {
    const options: HandLandmarkerOptions = { runningMode: mode };
    await (task as HandLandmarker).setOptions(options);
  },
  warmup(task, frame) {
    (task as HandLandmarker).detect(frame);
  },
  detectImage(task, frame) {
    return mapHandResult((task as HandLandmarker).detect(frame));
  },
  detectVideo(task, frame, timestampMs) {
    return mapHandResult((task as HandLandmarker).detectForVideo(frame, timestampMs));
  },
  mapResult(raw) {
    return mapHandResult(raw as MpHandResultLike);
  },
};

const gestureRecognizerAdapter: TaskAdapter<"gesture_recognizer"> = {
  kind: "gesture_recognizer",
  normalizeOptions(opts) {
    const minHandDetectionConfidence = optionalUnit(
      "minHandDetectionConfidence",
      opts.minHandDetectionConfidence,
    );
    const minHandPresenceConfidence = optionalUnit(
      "minHandPresenceConfidence",
      opts.minHandPresenceConfidence,
    );
    const minTrackingConfidence = optionalUnit("minTrackingConfidence", opts.minTrackingConfidence);
    return {
      delegate: normalizeDelegate(opts.delegate),
      numHands: normalizeNumHands(opts.numHands, "gesture_recognizer"),
      ...(minHandDetectionConfidence !== undefined && { minHandDetectionConfidence }),
      ...(minHandPresenceConfidence !== undefined && { minHandPresenceConfidence }),
      ...(minTrackingConfidence !== undefined && { minTrackingConfidence }),
    };
  },
  createOptions(bytes, config) {
    const options: GestureRecognizerOptions = {
      baseOptions: baseOptions(bytes, config),
      runningMode: "IMAGE",
      numHands: config.numHands,
      ...(config.minHandDetectionConfidence !== undefined && {
        minHandDetectionConfidence: config.minHandDetectionConfidence,
      }),
      ...(config.minHandPresenceConfidence !== undefined && {
        minHandPresenceConfidence: config.minHandPresenceConfidence,
      }),
      ...(config.minTrackingConfidence !== undefined && {
        minTrackingConfidence: config.minTrackingConfidence,
      }),
    };
    return options;
  },
  updateOptions(update) {
    const config: Partial<NormalizedTaskConfig> = {};
    const options: Record<string, unknown> = {};
    if (update.numHands !== undefined) {
      const numHands = normalizeCount("numHands", update.numHands, 1, MAX_NUM_HANDS);
      config.numHands = numHands;
      options.numHands = numHands;
    }
    if (update.minHandDetectionConfidence !== undefined) {
      checkUnitInterval("minHandDetectionConfidence", update.minHandDetectionConfidence);
      config.minHandDetectionConfidence = update.minHandDetectionConfidence;
      options.minHandDetectionConfidence = update.minHandDetectionConfidence;
    }
    if (update.minHandPresenceConfidence !== undefined) {
      checkUnitInterval("minHandPresenceConfidence", update.minHandPresenceConfidence);
      config.minHandPresenceConfidence = update.minHandPresenceConfidence;
      options.minHandPresenceConfidence = update.minHandPresenceConfidence;
    }
    if (update.minTrackingConfidence !== undefined) {
      checkUnitInterval("minTrackingConfidence", update.minTrackingConfidence);
      config.minTrackingConfidence = update.minTrackingConfidence;
      options.minTrackingConfidence = update.minTrackingConfidence;
    }
    return { config, options };
  },
  create(fileset, options) {
    return GestureRecognizer.createFromOptions(fileset, options as GestureRecognizerOptions);
  },
  async setRunningMode(task, mode) {
    const options: GestureRecognizerOptions = { runningMode: mode };
    await (task as GestureRecognizer).setOptions(options);
  },
  warmup(task, frame) {
    (task as GestureRecognizer).recognize(frame);
  },
  detectImage(task, frame) {
    return mapGestureResult((task as GestureRecognizer).recognize(frame));
  },
  detectVideo(task, frame, timestampMs) {
    return mapGestureResult((task as GestureRecognizer).recognizeForVideo(frame, timestampMs));
  },
  mapResult(raw) {
    return mapGestureResult(raw as MpHandResultLike);
  },
};

const poseLandmarkerAdapter: TaskAdapter<"pose_landmarker"> = {
  kind: "pose_landmarker",
  normalizeOptions(opts) {
    const minPoseDetectionConfidence = optionalUnit(
      "minPoseDetectionConfidence",
      opts.minPoseDetectionConfidence,
    );
    const minPosePresenceConfidence = optionalUnit(
      "minPosePresenceConfidence",
      opts.minPosePresenceConfidence,
    );
    const minTrackingConfidence = optionalUnit("minTrackingConfidence", opts.minTrackingConfidence);
    return {
      delegate: normalizeDelegate(opts.delegate),
      numHands: 0,
      numPoses: normalizeCount("numPoses", opts.numPoses, 1, MAX_NUM_POSES),
      ...(minPoseDetectionConfidence !== undefined && { minPoseDetectionConfidence }),
      ...(minPosePresenceConfidence !== undefined && { minPosePresenceConfidence }),
      ...(minTrackingConfidence !== undefined && { minTrackingConfidence }),
    };
  },
  createOptions(bytes, config) {
    const options: PoseLandmarkerOptions = {
      baseOptions: baseOptions(bytes, config),
      runningMode: "IMAGE",
      numPoses: config.numPoses ?? 1,
      // Segmentation masks are not exposed in this release.
      outputSegmentationMasks: false,
      ...(config.minPoseDetectionConfidence !== undefined && {
        minPoseDetectionConfidence: config.minPoseDetectionConfidence,
      }),
      ...(config.minPosePresenceConfidence !== undefined && {
        minPosePresenceConfidence: config.minPosePresenceConfidence,
      }),
      ...(config.minTrackingConfidence !== undefined && {
        minTrackingConfidence: config.minTrackingConfidence,
      }),
    };
    return options;
  },
  updateOptions(update) {
    const config: Partial<NormalizedTaskConfig> = {};
    const options: Record<string, unknown> = {};
    if (update.numPoses !== undefined) {
      const numPoses = normalizeCount("numPoses", update.numPoses, 1, MAX_NUM_POSES);
      config.numPoses = numPoses;
      options.numPoses = numPoses;
    }
    if (update.minPoseDetectionConfidence !== undefined) {
      checkUnitInterval("minPoseDetectionConfidence", update.minPoseDetectionConfidence);
      config.minPoseDetectionConfidence = update.minPoseDetectionConfidence;
      options.minPoseDetectionConfidence = update.minPoseDetectionConfidence;
    }
    if (update.minPosePresenceConfidence !== undefined) {
      checkUnitInterval("minPosePresenceConfidence", update.minPosePresenceConfidence);
      config.minPosePresenceConfidence = update.minPosePresenceConfidence;
      options.minPosePresenceConfidence = update.minPosePresenceConfidence;
    }
    if (update.minTrackingConfidence !== undefined) {
      checkUnitInterval("minTrackingConfidence", update.minTrackingConfidence);
      config.minTrackingConfidence = update.minTrackingConfidence;
      options.minTrackingConfidence = update.minTrackingConfidence;
    }
    return { config, options };
  },
  create(fileset, options) {
    return PoseLandmarker.createFromOptions(fileset, options as PoseLandmarkerOptions);
  },
  async setRunningMode(task, mode) {
    const options: PoseLandmarkerOptions = { runningMode: mode };
    await (task as PoseLandmarker).setOptions(options);
  },
  warmup(task, frame) {
    (task as PoseLandmarker).detect(frame);
  },
  detectImage(task, frame) {
    return mapPoseResult((task as PoseLandmarker).detect(frame));
  },
  detectVideo(task, frame, timestampMs) {
    return mapPoseResult((task as PoseLandmarker).detectForVideo(frame, timestampMs));
  },
  mapResult(raw) {
    return mapPoseResult(raw as MpPoseResultLike);
  },
};

const faceDetectorAdapter: TaskAdapter<"face_detector"> = {
  kind: "face_detector",
  normalizeOptions(opts) {
    const minFaceDetectionConfidence = optionalUnit(
      "minFaceDetectionConfidence",
      opts.minFaceDetectionConfidence,
    );
    const minFaceSuppressionThreshold = optionalUnit(
      "minFaceSuppressionThreshold",
      opts.minFaceSuppressionThreshold,
    );
    return {
      delegate: normalizeDelegate(opts.delegate),
      numHands: 0,
      ...(minFaceDetectionConfidence !== undefined && { minFaceDetectionConfidence }),
      ...(minFaceSuppressionThreshold !== undefined && { minFaceSuppressionThreshold }),
    };
  },
  createOptions(bytes, config) {
    const options: FaceDetectorOptions = {
      baseOptions: baseOptions(bytes, config),
      runningMode: "IMAGE",
      ...(config.minFaceDetectionConfidence !== undefined && {
        minDetectionConfidence: config.minFaceDetectionConfidence,
      }),
      ...(config.minFaceSuppressionThreshold !== undefined && {
        minSuppressionThreshold: config.minFaceSuppressionThreshold,
      }),
    };
    return options;
  },
  updateOptions(update) {
    const config: Partial<NormalizedTaskConfig> = {};
    const options: Record<string, unknown> = {};
    if (update.minFaceDetectionConfidence !== undefined) {
      checkUnitInterval("minFaceDetectionConfidence", update.minFaceDetectionConfidence);
      config.minFaceDetectionConfidence = update.minFaceDetectionConfidence;
      options.minDetectionConfidence = update.minFaceDetectionConfidence;
    }
    if (update.minFaceSuppressionThreshold !== undefined) {
      checkUnitInterval("minFaceSuppressionThreshold", update.minFaceSuppressionThreshold);
      config.minFaceSuppressionThreshold = update.minFaceSuppressionThreshold;
      options.minSuppressionThreshold = update.minFaceSuppressionThreshold;
    }
    return { config, options };
  },
  create(fileset, options) {
    return FaceDetector.createFromOptions(fileset, options as FaceDetectorOptions);
  },
  async setRunningMode(task, mode) {
    const options: FaceDetectorOptions = { runningMode: mode };
    await (task as FaceDetector).setOptions(options);
  },
  warmup(task, frame) {
    (task as FaceDetector).detect(frame);
  },
  detectImage(task, frame) {
    return mapDetectionResult((task as FaceDetector).detect(frame));
  },
  detectVideo(task, frame, timestampMs) {
    return mapDetectionResult((task as FaceDetector).detectForVideo(frame, timestampMs));
  },
  mapResult(raw) {
    return mapDetectionResult(raw as MpDetectionResultLike);
  },
};

const faceLandmarkerAdapter: TaskAdapter<"face_landmarker"> = {
  kind: "face_landmarker",
  normalizeOptions(opts) {
    const minFaceDetectionConfidence = optionalUnit(
      "minFaceDetectionConfidence",
      opts.minFaceDetectionConfidence,
    );
    const minFacePresenceConfidence = optionalUnit(
      "minFacePresenceConfidence",
      opts.minFacePresenceConfidence,
    );
    const minTrackingConfidence = optionalUnit("minTrackingConfidence", opts.minTrackingConfidence);
    return {
      delegate: normalizeDelegate(opts.delegate),
      numHands: 0,
      numFaces: normalizeCount("numFaces", opts.numFaces, 1, MAX_NUM_FACES),
      ...(minFaceDetectionConfidence !== undefined && { minFaceDetectionConfidence }),
      ...(minFacePresenceConfidence !== undefined && { minFacePresenceConfidence }),
      ...(minTrackingConfidence !== undefined && { minTrackingConfidence }),
      outputFaceBlendshapes: normalizeBoolean(
        "outputFaceBlendshapes",
        opts.outputFaceBlendshapes,
        true,
      ),
      outputFacialTransformationMatrixes: normalizeBoolean(
        "outputFacialTransformationMatrixes",
        opts.outputFacialTransformationMatrixes,
        true,
      ),
    };
  },
  createOptions(bytes, config) {
    const options: FaceLandmarkerOptions = {
      baseOptions: baseOptions(bytes, config),
      runningMode: "IMAGE",
      numFaces: config.numFaces ?? 1,
      outputFaceBlendshapes: config.outputFaceBlendshapes ?? true,
      outputFacialTransformationMatrixes: config.outputFacialTransformationMatrixes ?? true,
      ...(config.minFaceDetectionConfidence !== undefined && {
        minFaceDetectionConfidence: config.minFaceDetectionConfidence,
      }),
      ...(config.minFacePresenceConfidence !== undefined && {
        minFacePresenceConfidence: config.minFacePresenceConfidence,
      }),
      ...(config.minTrackingConfidence !== undefined && {
        minTrackingConfidence: config.minTrackingConfidence,
      }),
    };
    return options;
  },
  updateOptions(update) {
    const config: Partial<NormalizedTaskConfig> = {};
    const options: Record<string, unknown> = {};
    if (update.numFaces !== undefined) {
      const numFaces = normalizeCount("numFaces", update.numFaces, 1, MAX_NUM_FACES);
      config.numFaces = numFaces;
      options.numFaces = numFaces;
    }
    if (update.minFaceDetectionConfidence !== undefined) {
      checkUnitInterval("minFaceDetectionConfidence", update.minFaceDetectionConfidence);
      config.minFaceDetectionConfidence = update.minFaceDetectionConfidence;
      options.minFaceDetectionConfidence = update.minFaceDetectionConfidence;
    }
    if (update.minFacePresenceConfidence !== undefined) {
      checkUnitInterval("minFacePresenceConfidence", update.minFacePresenceConfidence);
      config.minFacePresenceConfidence = update.minFacePresenceConfidence;
      options.minFacePresenceConfidence = update.minFacePresenceConfidence;
    }
    if (update.minTrackingConfidence !== undefined) {
      checkUnitInterval("minTrackingConfidence", update.minTrackingConfidence);
      config.minTrackingConfidence = update.minTrackingConfidence;
      options.minTrackingConfidence = update.minTrackingConfidence;
    }
    if (update.outputFaceBlendshapes !== undefined) {
      checkBoolean("outputFaceBlendshapes", update.outputFaceBlendshapes);
      config.outputFaceBlendshapes = update.outputFaceBlendshapes;
      options.outputFaceBlendshapes = update.outputFaceBlendshapes;
    }
    if (update.outputFacialTransformationMatrixes !== undefined) {
      checkBoolean("outputFacialTransformationMatrixes", update.outputFacialTransformationMatrixes);
      config.outputFacialTransformationMatrixes = update.outputFacialTransformationMatrixes;
      options.outputFacialTransformationMatrixes = update.outputFacialTransformationMatrixes;
    }
    return { config, options };
  },
  create(fileset, options) {
    return FaceLandmarker.createFromOptions(fileset, options as FaceLandmarkerOptions);
  },
  async setRunningMode(task, mode) {
    const options: FaceLandmarkerOptions = { runningMode: mode };
    await (task as FaceLandmarker).setOptions(options);
  },
  warmup(task, frame) {
    (task as FaceLandmarker).detect(frame);
  },
  detectImage(task, frame) {
    return mapFaceResult((task as FaceLandmarker).detect(frame));
  },
  detectVideo(task, frame, timestampMs) {
    return mapFaceResult((task as FaceLandmarker).detectForVideo(frame, timestampMs));
  },
  mapResult(raw) {
    return mapFaceResult(raw as MpFaceResultLike);
  },
};

/** Task adapter registry, keyed by `ModelName`. */
export const TASK_ADAPTERS: Readonly<Record<ModelName, TaskAdapter>> = {
  hand_landmarker: handLandmarkerAdapter,
  gesture_recognizer: gestureRecognizerAdapter,
  pose_landmarker: poseLandmarkerAdapter,
  face_detector: faceDetectorAdapter,
  face_landmarker: faceLandmarkerAdapter,
};

/** Looks up the adapter for a model name; unknown kinds throw `MP_UNKNOWN_MODEL`. */
export function getAdapter(kind: ModelName): TaskAdapter {
  const adapter = (TASK_ADAPTERS as Record<string, TaskAdapter | undefined>)[kind];
  if (!adapter) {
    throw new MediaPipeError(
      ErrorCodes.UNKNOWN_MODEL,
      `unknown model '${String(kind)}'; known: ${MODEL_NAMES.join(", ")}`,
    );
  }
  return adapter;
}
