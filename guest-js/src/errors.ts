/** Stable `MP_*` error codes. Every rejection thrown by this package is a `MediaPipeError`. */
export const ErrorCodes = {
  NOT_INITIALIZED: "MP_NOT_INITIALIZED",
  INIT_FAILED: "MP_INIT_FAILED",
  MODEL_MISSING: "MP_MODEL_MISSING",
  MODEL_CORRUPT: "MP_MODEL_CORRUPT",
  MODEL_DOWNLOAD_FAILED: "MP_MODEL_DOWNLOAD_FAILED",
  DOWNLOAD_NOT_ALLOWED: "MP_DOWNLOAD_NOT_ALLOWED",
  UNKNOWN_MODEL: "MP_UNKNOWN_MODEL",
  TASK_NOT_FOUND: "MP_TASK_NOT_FOUND",
  TASK_CLOSED: "MP_TASK_CLOSED",
  STREAM_NOT_RUNNING: "MP_STREAM_NOT_RUNNING",
  STREAM_RUNNING: "MP_STREAM_RUNNING",
  INVALID_ARGUMENT: "MP_INVALID_ARGUMENT",
  ENGINE_INIT_FAILED: "MP_ENGINE_INIT_FAILED",
  PERMISSION_DENIED: "MP_PERMISSION_DENIED",
  IO: "MP_IO",
  UNKNOWN: "MP_UNKNOWN",
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export class MediaPipeError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "MediaPipeError";
    this.code = code;
  }
}

/** Normalizes anything thrown by `invoke()` or the engine into a `MediaPipeError`. */
export function toMediaPipeError(e: unknown): MediaPipeError {
  if (e instanceof MediaPipeError) return e;
  if (typeof e === "object" && e !== null) {
    const code = (e as { code?: unknown }).code;
    const message = (e as { message?: unknown }).message;
    if (typeof code === "string" && code.startsWith("MP_")) {
      return new MediaPipeError(code as ErrorCode, typeof message === "string" ? message : "");
    }
  }
  const text = String(e);
  if (/not allowed|Permissions associated|permission/i.test(text)) {
    return new MediaPipeError(ErrorCodes.PERMISSION_DENIED, text);
  }
  if (/MP_[A-Z_]+/.test(text)) {
    const code = text.match(/MP_[A-Z_]+/)![0] as ErrorCode;
    return new MediaPipeError(code, text);
  }
  return new MediaPipeError(ErrorCodes.UNKNOWN, text);
}
