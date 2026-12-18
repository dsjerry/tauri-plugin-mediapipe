/**
 * Type-level regression guard for the package root's type exports.
 *
 * `guest-js/src/errors.ts` defines `ErrorCode`, the union of the stable
 * `MP_*` codes. It used to be reachable only indirectly (as
 * `typeof ErrorCodes[keyof typeof ErrorCodes]` or `MediaPipeError["code"]`),
 * because the root module did not re-export it. This fixture fails to compile
 * if the re-export is ever dropped again.
 *
 * It is checked with `tsc --noEmit` (see `guest-js/test/types/tsconfig.json`);
 * it is never bundled and never executed.
 */
import { ErrorCodes, MediaPipeError, type ErrorCode, type FrameSource, type StartStreamOptions } from "../../dist/index.js";

/** `ErrorCode` must be importable from the package root. */
const code: ErrorCode = ErrorCodes.IO;

/** …and it must be exactly the union of the `ErrorCodes` values. */
type Expected = (typeof ErrorCodes)[keyof typeof ErrorCodes];
type Assert<T extends true> = T;
type IsEqual<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type _ErrorCodeMatchesErrorCodes = Assert<IsEqual<ErrorCode, Expected>>;

/** New optional stream fields and frame sources stay part of the public types. */
type _MaxFpsOptional = Assert<IsEqual<StartStreamOptions["maxFps"], number | undefined>>;
type _SignalOptional = Assert<IsEqual<StartStreamOptions["signal"], AbortSignal | undefined>>;
type _FrameSourceHasImageData = Assert<Extract<FrameSource, ImageData> extends ImageData ? true : false>;
type _FrameSourceHasVideoFrame = Assert<Extract<FrameSource, VideoFrame> extends VideoFrame ? true : false>;
type _ErrorHasOptionalCause = Assert<IsEqual<MediaPipeError["cause"], unknown>>;

export { code };
export type {
  ErrorCode,
  Expected,
  _MaxFpsOptional,
  _SignalOptional,
  _FrameSourceHasImageData,
  _FrameSourceHasVideoFrame,
  _ErrorHasOptionalCause,
};
