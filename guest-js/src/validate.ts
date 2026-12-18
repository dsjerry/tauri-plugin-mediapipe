/** Runtime argument validation, kept pure so it can be unit-tested under Node. */
import { ErrorCodes, MediaPipeError } from "./errors.js";
import type { CreateTaskOptions, Delegate, ModelName, StartStreamOptions } from "./types.js";

export const MODEL_NAMES: readonly ModelName[] = ["hand_landmarker", "gesture_recognizer"];
export const MAX_NUM_HANDS = 8;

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

export function normalizeNumHands(value: unknown, kind: ModelName): number {
  if (value === undefined) return kind === "gesture_recognizer" ? 1 : 2;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_NUM_HANDS) {
    throw invalidArgument("numHands", `must be an integer between 1 and ${MAX_NUM_HANDS}`);
  }
  return value;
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
  if (opts.warmup !== undefined && typeof opts.warmup !== "boolean") {
    throw invalidArgument("warmup", "must be a boolean");
  }
  if (opts.cacheModelBytes !== undefined && typeof opts.cacheModelBytes !== "boolean") {
    throw invalidArgument("cacheModelBytes", "must be a boolean");
  }
  return value as CreateTaskOptions;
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
