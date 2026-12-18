/** Runtime argument validation, kept pure so it can be unit-tested under Node. */
import { ErrorCodes, MediaPipeError } from "./errors.js";
import type { CreateTaskOptions, Delegate, ModelName, StartStreamOptions } from "./types.js";

export const MODEL_NAMES: readonly ModelName[] = [
  "hand_landmarker",
  "gesture_recognizer",
  "pose_landmarker",
  "face_detector",
  "face_landmarker",
];
export const MAX_NUM_HANDS = 8;
export const MAX_NUM_POSES = 8;
export const MAX_NUM_FACES = 8;

const BOOLEAN_OPTIONS = [
  "warmup",
  "cacheModelBytes",
  "outputFaceBlendshapes",
  "outputFacialTransformationMatrixes",
] as const;

const THRESHOLD_OPTIONS = [
  "minHandDetectionConfidence",
  "minHandPresenceConfidence",
  "minPoseDetectionConfidence",
  "minPosePresenceConfidence",
  "minFaceDetectionConfidence",
  "minFacePresenceConfidence",
  "minFaceSuppressionThreshold",
  "minTrackingConfidence",
] as const;

export function invalidArgument(name: string, message: string): MediaPipeError {
  return new MediaPipeError(ErrorCodes.INVALID_ARGUMENT, `${name} ${message}`);
}

/** Mirrors the Rust side: an unrecognized model name is `MP_UNKNOWN_MODEL`. */
export function assertModelName(name: unknown): asserts name is ModelName {
  if (typeof name !== "string" || !(MODEL_NAMES as readonly string[]).includes(name)) {
    throw new MediaPipeError(
      ErrorCodes.UNKNOWN_MODEL,
      `unknown model '${String(name)}'; known: ${MODEL_NAMES.join(", ")}`,
    );
  }
}

export function checkUnitInterval(name: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw invalidArgument(name, "must be a number between 0 and 1");
  }
}

export function checkBoolean(name: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "boolean") {
    throw invalidArgument(name, "must be a boolean");
  }
}

/** Validates an optional boolean and fills in the default when omitted. */
export function normalizeBoolean(name: string, value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw invalidArgument(name, "must be a boolean");
  }
  return value;
}

/** Validates an integer count in [1, max] and fills in the default when omitted. */
export function normalizeCount(
  name: string,
  value: unknown,
  fallback: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw invalidArgument(name, `must be an integer between 1 and ${max}`);
  }
  return value;
}

export function normalizeNumHands(value: unknown, kind: ModelName): number {
  const fallback = kind === "gesture_recognizer" ? 1 : 2;
  return normalizeCount("numHands", value, fallback, MAX_NUM_HANDS);
}

export function normalizeDelegate(value: unknown): Delegate {
  if (value === undefined) return "GPU";
  if (value !== "GPU" && value !== "CPU") throw invalidArgument("delegate", 'must be "GPU" or "CPU"');
  return value;
}

/** `null`/`undefined` mean "use defaults"; anything else must be a plain object. */
export function normalizeCreateTaskOptions(value: unknown): CreateTaskOptions {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new MediaPipeError(ErrorCodes.INVALID_ARGUMENT, "task options must be an object");
  }
  const opts = value as Record<string, unknown>;
  for (const name of BOOLEAN_OPTIONS) checkBoolean(name, opts[name]);
  for (const name of THRESHOLD_OPTIONS) checkUnitInterval(name, opts[name]);
  normalizeCount("numHands", opts.numHands, 1, MAX_NUM_HANDS);
  normalizeCount("numPoses", opts.numPoses, 1, MAX_NUM_POSES);
  normalizeCount("numFaces", opts.numFaces, 1, MAX_NUM_FACES);
  normalizeDelegate(opts.delegate);
  if (opts.modelBytes !== undefined) {
    if (!(opts.modelBytes instanceof Uint8Array) || opts.modelBytes.length === 0) {
      throw invalidArgument("modelBytes", "must be a non-empty Uint8Array");
    }
  }
  return value as CreateTaskOptions;
}

/** Validates the `sourcePath` argument of `importModel`. */
export function assertImportSourcePath(sourcePath: unknown): asserts sourcePath is string {
  if (typeof sourcePath !== "string" || sourcePath.trim().length === 0) {
    throw invalidArgument("sourcePath", "must be a non-empty string");
  }
}

export function assertOnResult(onResult: unknown): void {
  if (typeof onResult !== "function") {
    throw invalidArgument("onResult", "must be a function");
  }
}

export function normalizeStartStreamOptions(value: unknown): StartStreamOptions {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MediaPipeError(ErrorCodes.INVALID_ARGUMENT, "stream options must be an object");
  }
  const opts = value as Record<string, unknown>;
  if (opts.onError !== undefined && typeof opts.onError !== "function") {
    throw invalidArgument("onError", "must be a function");
  }
  if (opts.maxFps !== undefined) {
    if (
      typeof opts.maxFps !== "number" ||
      !Number.isFinite(opts.maxFps) ||
      opts.maxFps <= 0
    ) {
      throw invalidArgument("maxFps", "must be a positive number");
    }
  }
  const signal = opts.signal;
  if (signal !== undefined) {
    if (
      typeof signal !== "object" ||
      signal === null ||
      typeof (signal as { aborted?: unknown }).aborted !== "boolean" ||
      typeof (signal as { addEventListener?: unknown }).addEventListener !== "function"
    ) {
      throw invalidArgument("signal", "must be an AbortSignal");
    }
  }
  return value as StartStreamOptions;
}
