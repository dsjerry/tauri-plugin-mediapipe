/**
 * Automated acceptance run (M2–M4). Started with `?probe=1` when the dev
 * server was launched with MP_PROBE=1 so that REPORT: lines reach the terminal.
 *
 *   tauri dev   →  REPORT: {"step": …} lines, then REPORT: PROBE_RESULT {…}
 */
import { invoke } from "@tauri-apps/api/core";
import {
  closeTask,
  createTask,
  dispose,
  ensureModel,
  ErrorCodes,
  init,
  listModels,
  processFrame,
  removeModel,
  startStream,
  stopStream,
  toMediaPipeError,
  type HandResult,
  type Task,
} from "tauri-plugin-mediapipe";

import { draw, log } from "./main";

const soakSeconds = Number(new URLSearchParams(location.search).get("soak") ?? "15");
// Destructive cache round-trip needs MP_PROBE_MODELS=1 (it re-downloads a model).
const testModelCache = (window as Window & { __MP_PROBE_MODELS?: boolean }).__MP_PROBE_MODELS === true;

function report(obj: unknown) {
  fetch("/__report", { method: "POST", body: typeof obj === "string" ? obj : JSON.stringify(obj) }).catch(() => {});
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function handBitmap() {
  const blob = await fetch("/hand.jpg").then((r) => r.blob());
  return createImageBitmap(blob);
}

export async function runProbe() {
  // Results are stored per step so the final check reads each step's own numbers.
  const steps: Record<string, Record<string, unknown>> = {};
  let current = "start";
  const step = (name: string, data: Record<string, unknown> = {}) => {
    current = name;
    steps[name] = data;
    report({ step: name, ...data });
    log(`${name} ${JSON.stringify(data)}`);
  };

  try {
    // 1. init
    let t0 = performance.now();
    const info = await init();
    step("init", {
      ms: Math.round(performance.now() - t0),
      version: info.version,
      cached: info.cached,
      modelsDir: info.modelsDir,
      models: info.models.map((m) => `${m.name}:${m.cached ? "cached" : m.error}`),
    });

    // 2. model: local-only first → must be MISSING on a fresh cache, then download
    t0 = performance.now();
    let missingCode = "none";
    try {
      await ensureModel("hand_landmarker", { download: false });
    } catch (e) {
      missingCode = toMediaPipeError(e).code;
    }
    let lastProgress = 0;
    const status = await ensureModel("hand_landmarker", { onProgress: (p) => (lastProgress = p.received) });
    const listed = await listModels();
    // The command takes an optional `force`; false must reuse the verified cache.
    const cacheReuse = await invoke<{ status: string }>("plugin:mediapipe|download_model", {
      name: "hand_landmarker",
      force: false,
    });
    step("ensure_model", {
      missingBefore: missingCode,
      status: status.status,
      source: status.source,
      size: status.size,
      ms: Math.round(performance.now() - t0),
      progressEvents: lastProgress > 0,
      cacheReuse: cacheReuse.status,
      listed: listed.map((m) => ({ name: m.name, cached: m.cached, actualSize: m.actualSize, error: m.error })),
    });

    // 3. task + warm-up
    t0 = performance.now();
    const task: Task<"hand_landmarker"> = await createTask("hand_landmarker", {
      numHands: 2,
      minHandDetectionConfidence: 0.4,
      minHandPresenceConfidence: 0.4,
      minTrackingConfidence: 0.4,
    });
    step("create_task", {
      delegate: task.delegate,
      numHands: task.numHands,
      warmupMs: task.warmupMs,
      totalMs: Math.round(performance.now() - t0),
    });

    // 4. static frames
    const bmp = await handBitmap();
    const first = await processFrame(task.id, bmp);
    const lat: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t = performance.now();
      await processFrame(task.id, bmp);
      lat.push(performance.now() - t);
    }
    const h0 = first.hands[0];
    step("static", {
      hands: first.hands.length,
      landmarksPerHand: h0?.landmarks.length ?? 0,
      handedness: h0?.handedness,
      wrist: h0?.landmarks[0],
      middleTip: h0?.landmarks[12],
      medianMs: +median(lat).toFixed(2),
      p95Ms: +[...lat].sort((a, b) => a - b)[9].toFixed(2),
      res720: await (async () => {
        const c = document.createElement("canvas");
        c.width = 720; c.height = 480;
        c.getContext("2d")!.drawImage(bmp, 0, 0, 720, 480);
        const r = await processFrame(task.id, c);
        return { hands: r.hands.length, wrist: r.hands[0]?.landmarks[0] };
      })(),
    });
    draw(bmp, bmp.width, bmp.height, first);

    // 5. stream from a synthetic <video> (canvas.captureStream), no camera needed
    const src = document.createElement("canvas");
    src.width = 640; src.height = 480;
    const sctx = src.getContext("2d")!;
    let phase = 0;
    const anim = () => {
      phase += 0.05;
      sctx.fillStyle = "#222"; sctx.fillRect(0, 0, 640, 480);
      const s = 0.25, w = bmp.width * s, h = bmp.height * s;
      sctx.drawImage(bmp, 320 - w / 2 + Math.sin(phase) * 80, 240 - h / 2 + Math.cos(phase) * 40, w, h);
      requestAnimationFrame(anim);
    };
    anim();
    const video = document.createElement("video");
    video.muted = true;
    video.srcObject = src.captureStream(30);
    report("stream: captureStream created, calling play()");
    const played = await Promise.race([
      video.play().then(() => "play resolved"),
      new Promise<string>((res) => setTimeout(() => res("play timeout"), 3000)),
    ]);
    const readyStateAtPlay = video.readyState;
    await new Promise((res) => setTimeout(res, 500));
    report(`stream: ${played}; readyState ${readyStateAtPlay} -> ${video.readyState}; videoWidth ${video.videoWidth}`);
    // WKWebView may refuse autoplay without a gesture; fall back to the canvas as the frame source.
    const frameSource: HTMLVideoElement | HTMLCanvasElement = video.readyState >= 2 ? video : src;
    const sourceKind = frameSource === video ? "video" : "canvas-fallback";

    let frames = 0, handsSeen = 0, withHand = 0;
    const streamT0 = performance.now();
    await startStream(task.id, frameSource, (r: HandResult) => {
      frames++;
      handsSeen = Math.max(handsSeen, r.hands.length);
      if (r.hands.length) withHand++;
      if (frames % 30 === 0) draw(frameSource, frameSource === video ? video.videoWidth : src.width, frameSource === video ? video.videoHeight : src.height, r);
    });
    report(`stream: startStream resolved after ${Math.round(performance.now() - streamT0)} ms`);
    // While streaming, the same task must reject processFrame and a second stream.
    let processFrameWhileStreaming = "none";
    try {
      await processFrame(task, bmp);
    } catch (e) {
      processFrameWhileStreaming = toMediaPipeError(e).code;
    }
    let secondStreamCode = "none";
    try {
      await startStream(task.id, frameSource, () => {});
    } catch (e) {
      secondStreamCode = toMediaPipeError(e).code;
    }
    const half = soakSeconds * 1000 / 2;
    const framesAtHalf = await new Promise<number>((res) => setTimeout(() => res(frames), half));
    await new Promise((res) => setTimeout(res, half));
    const streamMs = performance.now() - streamT0;
    const stopped = stopStream(task.id);
    const framesAfterStop = frames;
    await new Promise((res) => setTimeout(res, 300));
    step("stream", {
      source: sourceKind,
      played,
      seconds: +(streamMs / 1000).toFixed(1),
      frames,
      fps: +((frames / streamMs) * 1000).toFixed(1),
      fpsFirstHalf: +((framesAtHalf / half) * 1000).toFixed(1),
      fpsSecondHalf: +(((frames - framesAtHalf) / half) * 1000).toFixed(1),
      framesWithHand: withHand,
      maxHands: handsSeen,
      stopReturned: stopped,
      framesAfterStop: frames - framesAfterStop,
      processFrameWhileStreaming,
      secondStreamCode,
    });

    // 6. gesture: local-only must be MISSING first (fresh), then download; runs concurrently with the hand task
    let gestureMissing = "none";
    try {
      await ensureModel("gesture_recognizer", { download: false });
    } catch (e) {
      gestureMissing = toMediaPipeError(e).code;
    }
    t0 = performance.now();
    const gs = await ensureModel("gesture_recognizer");
    const gesture: Task<"gesture_recognizer"> = await createTask("gesture_recognizer", { numHands: 1 });
    const gr = await processFrame(gesture, bmp);
    const hr = await processFrame(task.id, bmp); // hand task still alive alongside gesture task
    const gr2 = await processFrame(gesture, bmp); // and gesture still answers afterwards
    if (testModelCache) {
      // model management round-trip: remove the gesture cache, see it missing, fetch it again
      const before = await listModels();
      const removed = await removeModel("gesture_recognizer");
      const afterRemove = await listModels();
      const redownload = await ensureModel("gesture_recognizer");
      const afterRedownload = await listModels();
      step("models", {
        before: before.map((m) => `${m.name}:${m.cached}`),
        removed: removed.removed,
        afterRemove: afterRemove.map((m) => `${m.name}:${m.error}`),
        redownloadStatus: redownload.status,
        afterRedownload: afterRedownload.map((m) => `${m.name}:${m.cached}`),
      });
    }

    step("gesture", {
      missingBefore: gestureMissing,
      status: gs.status,
      delegate: gesture.delegate,
      warmupMs: gesture.warmupMs,
      ensureMs: Math.round(performance.now() - t0),
      gestures: gr.gestures.map((g) => `${g.categoryName}:${g.score.toFixed(2)}@${g.handIndex}`),
      hands: gr.hands.length,
      concurrentHandTaskStillWorks: hr.hands.length,
      gestureTaskStillWorks: gr2.gestures.length,
    });

    // 7. lifecycle: unknown model, closed task, close twice, dispose
    let unknownCode = "none";
    try {
      await invoke("plugin:mediapipe|ensure_model", { name: "face_detector" });
    } catch (e) {
      unknownCode = toMediaPipeError(e).code;
    }
    await closeTask(task.id);
    let closedCode = "none";
    try {
      await processFrame(task.id, bmp);
    } catch (e) {
      closedCode = toMediaPipeError(e).code;
    }
    let closedStreamCode = "none";
    try {
      await startStream(task.id, video, () => {});
    } catch (e) {
      closedStreamCode = toMediaPipeError(e).code;
    }
    await dispose();
    let disposedCode = "none";
    try {
      await processFrame(gesture.id, bmp);
    } catch (e) {
      disposedCode = toMediaPipeError(e).code;
    }
    const afterDispose = await invoke<{ cached: string[] }>("plugin:mediapipe|init").then((i) => i.cached);
    step("lifecycle", {
      unknownModel: unknownCode,
      closedTask: closedCode,
      closedStream: closedStreamCode,
      afterDispose: disposedCode,
      cachedAfter: afterDispose,
      expectedClosed: ErrorCodes.TASK_CLOSED,
    });

    const S = steps as Record<string, any>;
    const pass =
      S.static.landmarksPerHand === 21 &&
      S.static.hands >= 1 &&
      S.static.medianMs < 25 &&
      Math.max(S.stream.fpsFirstHalf, S.stream.fpsSecondHalf) >= 25 &&
      S.stream.framesAfterStop === 0 &&
      S.stream.stopReturned === true &&
      S.gesture.gestures.length > 0 &&
      S.gesture.concurrentHandTaskStillWorks === 1 &&
      S.gesture.gestureTaskStillWorks === 1 &&
      (!testModelCache ||
        (S.models.removed === true &&
          S.models.afterRemove.includes("gesture_recognizer:MP_MODEL_MISSING") &&
          S.models.afterRedownload.includes("gesture_recognizer:true"))) &&
      S.stream.processFrameWhileStreaming === ErrorCodes.STREAM_RUNNING &&
      S.stream.secondStreamCode === ErrorCodes.STREAM_RUNNING &&
      typeof S.init.modelsDir === "string" && S.init.modelsDir.length > 0 &&
      S.gesture.missingBefore === (S.gesture.status === "cached" ? "none" : ErrorCodes.MODEL_MISSING) &&
      S.ensure_model.missingBefore === (S.ensure_model.status === "cached" ? "none" : ErrorCodes.MODEL_MISSING) &&
      S.ensure_model.cacheReuse === "cached" &&
      S.lifecycle.closedTask === ErrorCodes.TASK_CLOSED &&
      S.lifecycle.closedStream === ErrorCodes.TASK_CLOSED &&
      S.lifecycle.afterDispose === ErrorCodes.TASK_CLOSED &&
      S.lifecycle.unknownModel === ErrorCodes.UNKNOWN_MODEL;
    report(`PROBE_RESULT ${pass ? "PASS" : "FAIL"} ${JSON.stringify(steps)}`);
    log(`PROBE_RESULT ${pass ? "PASS" : "FAIL"}`);
  } catch (e) {
    const err = toMediaPipeError(e);
    report(`PROBE_RESULT FAIL at step '${current}': ${String(err)} ${(err as Error).stack ?? ""}`);
    log(`PROBE_RESULT FAIL ${String(err)}`);
  }
}
