/**
 * Result mapping. Kept in its own module so the public API never leaks
 * `@mediapipe/tasks-vision` classes and the conversion can be unit-tested
 * without a WebView.
 */
import type { Gesture, GestureResult, HandLandmarks, HandResult, Landmark } from "./types.js";

interface MpCategory {
  categoryName: string;
  score: number;
}

interface MpLandmark {
  x: number;
  y: number;
  z: number;
}

/** The subset of MediaPipe's result types this plugin consumes. */
export interface MpHandResultLike {
  landmarks: MpLandmark[][];
  worldLandmarks?: MpLandmark[][];
  /** `HandLandmarker` uses `handedness`. */
  handedness?: MpCategory[][];
  /** Older rc builds exposed `handednesses`. */
  handednesses?: MpCategory[][];
  gestures?: MpCategory[][];
}

export function toLandmark(l: MpLandmark): Landmark {
  return { x: l.x, y: l.y, z: l.z };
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
