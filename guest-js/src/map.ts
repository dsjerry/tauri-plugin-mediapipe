/**
 * Result mapping. Kept in its own module so the public API never leaks
 * `@mediapipe/tasks-vision` classes and the conversion can be unit-tested
 * without a WebView. Only plain arrays/objects are copied out; no MediaPipe
 * class instances or WASM-owned resources survive.
 */
import type {
  Blendshape,
  BoundingBox,
  Category,
  Detection,
  DetectionResult,
  Face,
  FaceResult,
  Gesture,
  GestureResult,
  HandLandmarks,
  HandResult,
  Landmark,
  Pose,
  PoseResult,
} from "./types.js";

export interface MpCategory {
  categoryName: string;
  score: number;
  index?: number;
  displayName?: string;
}

export interface MpLandmark {
  x: number;
  y: number;
  z: number;
  visibility?: number;
  presence?: number;
}

/** The subset of MediaPipe's hand/gesture result types this plugin consumes. */
export interface MpHandResultLike {
  landmarks: MpLandmark[][];
  worldLandmarks?: MpLandmark[][];
  /** `HandLandmarker` uses `handedness`. */
  handedness?: MpCategory[][];
  /** Older rc builds exposed `handednesses`. */
  handednesses?: MpCategory[][];
  gestures?: MpCategory[][];
}

export interface MpPoseResultLike {
  landmarks: MpLandmark[][];
  worldLandmarks?: MpLandmark[][];
}

export interface MpBoundingBox {
  originX: number;
  originY: number;
  width: number;
  height: number;
  angle?: number;
}

export interface MpKeypoint {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
  presence?: number;
}

export interface MpDetectionLike {
  boundingBox?: MpBoundingBox;
  categories?: MpCategory[];
  keypoints?: MpKeypoint[];
}

export interface MpDetectionResultLike {
  detections?: MpDetectionLike[];
}

export interface MpClassifications {
  categories?: MpCategory[];
  headIndex?: number;
  headName?: string;
}

export interface MpMatrix {
  rows?: number;
  columns?: number;
  data?: number[];
}

export interface MpFaceResultLike {
  faceLandmarks?: MpLandmark[][];
  faceBlendshapes?: MpClassifications[];
  facialTransformationMatrixes?: MpMatrix[];
}

export function toLandmark(l: MpLandmark): Landmark {
  const landmark: Landmark = { x: l.x, y: l.y, z: l.z };
  if (l.visibility !== undefined) landmark.visibility = l.visibility;
  if (l.presence !== undefined) landmark.presence = l.presence;
  return landmark;
}

export function mapHands(r: MpHandResultLike): HandLandmarks[] {
  const handed = r.handedness ?? r.handednesses ?? [];
  const world = r.worldLandmarks ?? [];
  return r.landmarks.map((landmarks, i) => ({
    handedness: handed[i]?.[0]?.categoryName ?? "Unknown",
    handednessScore: handed[i]?.[0]?.score ?? 0,
    landmarks: landmarks.map(toLandmark),
    worldLandmarks: (world[i] ?? []).map(toLandmark),
  }));
}

export function mapHandResult(r: MpHandResultLike): HandResult {
  return { hands: mapHands(r) };
}

export function mapGestureResult(r: MpHandResultLike): GestureResult {
  const gestures: Gesture[] = [];
  (r.gestures ?? []).forEach((categories, handIndex) => {
    for (const c of categories) {
      gestures.push({ categoryName: c.categoryName, score: c.score, handIndex });
    }
  });
  return { ...mapHandResult(r), gestures };
}

export function mapPoseResult(r: MpPoseResultLike): PoseResult {
  const world = r.worldLandmarks ?? [];
  const poses: Pose[] = (r.landmarks ?? []).map((landmarks, i) => ({
    landmarks: landmarks.map(toLandmark),
    worldLandmarks: (world[i] ?? []).map(toLandmark),
  }));
  return { poses };
}

function mapCategory(c: MpCategory): Category {
  const category: Category = {
    index: c.index ?? 0,
    categoryName: c.categoryName ?? "",
    score: c.score ?? 0,
  };
  if (typeof c.displayName === "string" && c.displayName !== "") {
    category.displayName = c.displayName;
  }
  return category;
}

function toKeypointLandmark(k: MpKeypoint): Landmark {
  return toLandmark({
    x: k.x,
    y: k.y,
    z: k.z ?? 0,
    visibility: k.visibility,
    presence: k.presence,
  });
}

function mapDetection(d: MpDetectionLike): Detection {
  const box = d.boundingBox;
  const boundingBox: BoundingBox = {
    originX: box?.originX ?? 0,
    originY: box?.originY ?? 0,
    width: box?.width ?? 0,
    height: box?.height ?? 0,
  };
  if (box && typeof box.angle === "number") boundingBox.angle = box.angle;
  return {
    boundingBox,
    categories: (d.categories ?? []).map(mapCategory),
    keypoints: (d.keypoints ?? []).map(toKeypointLandmark),
  };
}

export function mapDetectionResult(r: MpDetectionResultLike): DetectionResult {
  return { detections: (r.detections ?? []).map(mapDetection) };
}

function mapBlendshape(c: MpCategory): Blendshape {
  return {
    categoryName: c.categoryName ?? "",
    score: c.score ?? 0,
    index: c.index ?? 0,
  };
}

export function mapFaceResult(r: MpFaceResultLike): FaceResult {
  const blendshapes = r.faceBlendshapes ?? [];
  const matrices = r.facialTransformationMatrixes ?? [];
  const faces: Face[] = (r.faceLandmarks ?? []).map((landmarks, i) => {
    const face: Face = { landmarks: landmarks.map(toLandmark) };
    const classification = blendshapes[i];
    if (classification) {
      face.blendshapes = (classification.categories ?? []).map(mapBlendshape);
    }
    const matrix = matrices[i];
    if (matrix && Array.isArray(matrix.data)) {
      // Same order as MediaPipe's Matrix.data; not transposed.
      face.transformationMatrix = matrix.data.slice();
    }
    return face;
  });
  return { faces };
}
