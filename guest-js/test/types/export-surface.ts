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
import {
  ErrorCodes,
  MediaPipeError,
  importModel,
  pauseStream,
  resumeStream,
  setStreamSource,
  streamFrames,
  streamStats,
  updateTask,
  type Blendshape,
  type BoundingBox,
  type Category,
  type CreateTaskOptions,
  type Detection,
  type DetectionResult,
  type ErrorCode,
  type Face,
  type FaceResult,
  type FrameResult,
  type FrameSource,
  type ImportResult,
  type Landmark,
  type ModelName,
  type Pose,
  type PoseResult,
  type ResultFor,
  type StartStreamOptions,
  type StreamFramesOptions,
  type StreamStats,
  type Task,
  type UpdateTaskOptions,
} from "../../dist/index.js";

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

/** The model-name union covers all five manifest models. */
type _ModelNameUnion = Assert<
  IsEqual<
    ModelName,
    "hand_landmarker" | "gesture_recognizer" | "pose_landmarker" | "face_detector" | "face_landmarker"
  >
>;

/** ResultFor maps each kind to its result type. */
type _ResultForHand = Assert<IsEqual<ResultFor<"hand_landmarker">, import("../../dist/index.js").HandResult>>;
type _ResultForGesture = Assert<IsEqual<ResultFor<"gesture_recognizer">, import("../../dist/index.js").GestureResult>>;
type _ResultForPose = Assert<IsEqual<ResultFor<"pose_landmarker">, PoseResult>>;
type _ResultForFaceDetector = Assert<IsEqual<ResultFor<"face_detector">, DetectionResult>>;
type _ResultForFaceLandmarker = Assert<IsEqual<ResultFor<"face_landmarker">, FaceResult>>;

/** New optional landmark fields stay optional. */
type _LandmarkVisibilityOptional = Assert<IsEqual<Landmark["visibility"], number | undefined>>;
type _LandmarkPresenceOptional = Assert<IsEqual<Landmark["presence"], number | undefined>>;

/** New result shapes. */
type _PoseShape = Assert<
  IsEqual<Pose["landmarks"], Landmark[]> & IsEqual<Pose["worldLandmarks"], Landmark[]>
>;
type _PoseResultShape = Assert<IsEqual<PoseResult["poses"], Pose[]>>;
type _BoundingBoxShape = Assert<
  IsEqual<BoundingBox["originX"], number> &
    IsEqual<BoundingBox["width"], number> &
    IsEqual<BoundingBox["angle"], number | undefined>
>;
type _CategoryShape = Assert<
  IsEqual<Category["index"], number> &
    IsEqual<Category["categoryName"], string> &
    IsEqual<Category["displayName"], string | undefined> &
    IsEqual<Category["score"], number>
>;
type _DetectionShape = Assert<
  IsEqual<Detection["boundingBox"], BoundingBox> &
    IsEqual<Detection["categories"], Category[]> &
    IsEqual<Detection["keypoints"], Landmark[]>
>;
type _DetectionResultShape = Assert<IsEqual<DetectionResult["detections"], Detection[]>>;
type _BlendshapeShape = Assert<
  IsEqual<Blendshape["categoryName"], string> &
    IsEqual<Blendshape["score"], number> &
    IsEqual<Blendshape["index"], number>
>;
type _FaceShape = Assert<
  IsEqual<Face["landmarks"], Landmark[]> &
    IsEqual<Face["blendshapes"], Blendshape[] | undefined> &
    IsEqual<Face["transformationMatrix"], number[] | undefined>
>;
type _FaceResultShape = Assert<IsEqual<FaceResult["faces"], Face[]>>;

/** New CreateTaskOptions fields exist and stay optional; Task shape is unchanged. */
type _NewTaskOptions = Assert<
  IsEqual<CreateTaskOptions["numPoses"], number | undefined> &
    IsEqual<CreateTaskOptions["minPoseDetectionConfidence"], number | undefined> &
    IsEqual<CreateTaskOptions["minPosePresenceConfidence"], number | undefined> &
    IsEqual<CreateTaskOptions["numFaces"], number | undefined> &
    IsEqual<CreateTaskOptions["minFaceDetectionConfidence"], number | undefined> &
    IsEqual<CreateTaskOptions["minFacePresenceConfidence"], number | undefined> &
    IsEqual<CreateTaskOptions["minFaceSuppressionThreshold"], number | undefined> &
    IsEqual<CreateTaskOptions["outputFaceBlendshapes"], boolean | undefined> &
    IsEqual<CreateTaskOptions["outputFacialTransformationMatrixes"], boolean | undefined> &
    IsEqual<CreateTaskOptions["modelBytes"], Uint8Array | undefined>
>;
type _TaskNumHandsUnchanged = Assert<IsEqual<Task["numHands"], number>>;

/** Offline import surface: ImportResult shape and importModel signature. */
type _ImportResultShape = Assert<
  IsEqual<ImportResult["name"], ModelName> &
    IsEqual<ImportResult["path"], string> &
    IsEqual<ImportResult["size"], number>
>;
type _ImportModelSignature = Assert<
  IsEqual<typeof importModel, (name: ModelName, sourcePath: string) => Promise<ImportResult>>
>;

/** Live task updates: hot-updatable options only, no create-only fields. */
type _UpdateTaskOptionsFields = Assert<
  IsEqual<UpdateTaskOptions["numHands"], number | undefined> &
    IsEqual<UpdateTaskOptions["minHandDetectionConfidence"], number | undefined> &
    IsEqual<UpdateTaskOptions["minHandPresenceConfidence"], number | undefined> &
    IsEqual<UpdateTaskOptions["minTrackingConfidence"], number | undefined> &
    IsEqual<UpdateTaskOptions["numPoses"], number | undefined> &
    IsEqual<UpdateTaskOptions["minPoseDetectionConfidence"], number | undefined> &
    IsEqual<UpdateTaskOptions["minPosePresenceConfidence"], number | undefined> &
    IsEqual<UpdateTaskOptions["numFaces"], number | undefined> &
    IsEqual<UpdateTaskOptions["minFaceDetectionConfidence"], number | undefined> &
    IsEqual<UpdateTaskOptions["minFacePresenceConfidence"], number | undefined> &
    IsEqual<UpdateTaskOptions["minFaceSuppressionThreshold"], number | undefined> &
    IsEqual<UpdateTaskOptions["outputFaceBlendshapes"], boolean | undefined> &
    IsEqual<UpdateTaskOptions["outputFacialTransformationMatrixes"], boolean | undefined>
>;
type _UpdateTaskOptionsCreateOnlyExcluded = Assert<
  "delegate" extends keyof UpdateTaskOptions
    ? false
    : "warmup" extends keyof UpdateTaskOptions
      ? false
      : "cacheModelBytes" extends keyof UpdateTaskOptions
        ? false
        : "modelBytes" extends keyof UpdateTaskOptions
          ? false
          : true
>;

/** Stream stats / iterator types and the six new runtime functions. */
type _StreamStatsShape = Assert<
  IsEqual<StreamStats["frames"], number> &
    IsEqual<StreamStats["skippedFrames"], number> &
    IsEqual<StreamStats["fps"], number> &
    IsEqual<StreamStats["avgProcessingMs"], number> &
    IsEqual<StreamStats["lastProcessingMs"], number> &
    IsEqual<StreamStats["lastResultAt"], number | null> &
    IsEqual<StreamStats["paused"], boolean> &
    IsEqual<StreamStats["lastError"], MediaPipeError | null>
>;
type _StreamFramesOptionsShape = Assert<
  IsEqual<StreamFramesOptions["maxFps"], number | undefined> &
    IsEqual<StreamFramesOptions["signal"], AbortSignal | undefined> &
    IsEqual<StreamFramesOptions["latestOnly"], boolean | undefined>
>;
type _FrameResultShape<K extends ModelName> = Assert<
  IsEqual<FrameResult<K>["result"], ResultFor<K>> &
    IsEqual<FrameResult<K>["timestampMs"], number> &
    IsEqual<FrameResult<K>["frameIndex"], number> &
    IsEqual<FrameResult<K>["processingMs"], number>
>;
type _FrameResultHand = _FrameResultShape<"hand_landmarker">;
type _UpdateTaskSignature = Assert<
  IsEqual<typeof updateTask, (task: Task | string, options: UpdateTaskOptions) => Promise<void>>
>;
type _PauseStreamSignature = Assert<IsEqual<typeof pauseStream, (task: Task | string) => boolean>>;
type _ResumeStreamSignature = Assert<IsEqual<typeof resumeStream, (task: Task | string) => boolean>>;
type _StreamStatsSignature = Assert<
  IsEqual<typeof streamStats, (task: Task | string) => StreamStats | null>
>;
type _SetStreamSourceSignature = Assert<
  IsEqual<typeof setStreamSource, (task: Task | string, source: FrameSource) => boolean>
>;
const _streamFramesCheck: <K extends ModelName>(
  task: Task<K> | string,
  source: FrameSource,
  opts?: StreamFramesOptions,
) => AsyncIterableIterator<FrameResult<K>> = streamFrames;
type _StreamFramesSignature = Assert<IsEqual<typeof _streamFramesCheck, typeof streamFrames>>;

export { code, _streamFramesCheck };
export type {
  ErrorCode,
  Expected,
  _MaxFpsOptional,
  _SignalOptional,
  _FrameSourceHasImageData,
  _FrameSourceHasVideoFrame,
  _ErrorHasOptionalCause,
  _ModelNameUnion,
  _ResultForHand,
  _ResultForGesture,
  _ResultForPose,
  _ResultForFaceDetector,
  _ResultForFaceLandmarker,
  _LandmarkVisibilityOptional,
  _LandmarkPresenceOptional,
  _PoseShape,
  _PoseResultShape,
  _BoundingBoxShape,
  _CategoryShape,
  _DetectionShape,
  _DetectionResultShape,
  _BlendshapeShape,
  _FaceShape,
  _FaceResultShape,
  _NewTaskOptions,
  _TaskNumHandsUnchanged,
  _ImportResultShape,
  _ImportModelSignature,
  _UpdateTaskOptionsFields,
  _UpdateTaskOptionsCreateOnlyExcluded,
  _StreamStatsShape,
  _StreamFramesOptionsShape,
  _FrameResultShape,
  _FrameResultHand,
  _UpdateTaskSignature,
  _PauseStreamSignature,
  _ResumeStreamSignature,
  _StreamStatsSignature,
  _SetStreamSourceSignature,
  _StreamFramesSignature,
};
