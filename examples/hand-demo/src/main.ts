/**
 * Minimal consumer of tauri-plugin-mediapipe. Four buttons, in the order a
 * real app would call things.
 *
 * When the Vite dev server runs with `MP_PROBE=1` it injects `window.__MP_PROBE`
 * (see vite.config.ts); in that case this module loads ./probe.ts and runs the
 * automated acceptance script instead of wiring the buttons. There is no
 * `?probe=1` query string: Tauri opens the bare devUrl configured in
 * tauri.conf.json, so a query string could not reach the page.
 */
import {
  ErrorCodes,
  closeTask,
  createTask,
  dispose,
  ensureModel,
  init,
  processFrame,
  startStream,
  stopStream,
  toMediaPipeError,
  type HandResult,
  type Task,
} from "tauri-plugin-mediapipe";

const logEl = document.getElementById("log")!;
const statusEl = document.getElementById("status")!;
const view = document.getElementById("view") as HTMLCanvasElement;
const ctx = view.getContext("2d")!;
const video = document.getElementById("src") as HTMLVideoElement;

export function log(s: string) {
  const line = `[${new Date().toLocaleTimeString()}] ${s}`;
  logEl.textContent += line + "\n";
  console.log(s);
}

export function setStatus(s: string) {
  statusEl.textContent = s;
}

/** Draws `source` fitted into the view canvas plus skeleton overlays. */
export function draw(source: CanvasImageSource, w: number, h: number, result?: HandResult) {
  const scale = Math.min(view.width / w, view.height / h);
  const dw = w * scale, dh = h * scale;
  ctx.fillStyle = "#222";
  ctx.fillRect(0, 0, view.width, view.height);
  ctx.drawImage(source, (view.width - dw) / 2, (view.height - dh) / 2, dw, dh);
  if (!result) return;
  const ox = (view.width - dw) / 2, oy = (view.height - dh) / 2;
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#22c55e";
  ctx.fillStyle = "#ef4444";
  for (const hand of result.hands) {
    const p = hand.landmarks.map((l) => [ox + l.x * dw, oy + l.y * dh] as const);
    for (const [a, b] of HAND_CONNECTIONS) {
      ctx.beginPath();
      ctx.moveTo(p[a][0], p[a][1]);
      ctx.lineTo(p[b][0], p[b][1]);
      ctx.stroke();
    }
    for (const [x, y] of p) {
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

// Wrist(0) + 4 joints per finger.
export const HAND_CONNECTIONS: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

let handTask: Task<"hand_landmarker"> | null = null;
let streamOn = false;
let streamBusy = false;
let streamAnimating = false;
let streamRaf: number | null = null;
let streamCapture: MediaStream | null = null;
let initBusy = false;
let gestureBusy = false;

const btnInit = document.getElementById("btn-init") as HTMLButtonElement;
const btnStatic = document.getElementById("btn-static") as HTMLButtonElement;
const btnStream = document.getElementById("btn-stream") as HTMLButtonElement;
const btnStop = document.getElementById("btn-stop") as HTMLButtonElement;
const btnGesture = document.getElementById("btn-gesture") as HTMLButtonElement;

/** Stops the plugin stream (if any) and tears down the synthetic video pipeline. */
function cleanupStream(reason?: string): boolean {
  const wasRunning = streamOn;
  if (handTask) {
    try {
      if (stopStream(handTask)) streamOn = false;
    } catch (e) {
      log("ERROR stopStream: " + String(e));
    }
  }
  streamOn = false;
  streamAnimating = false;
  if (streamRaf !== null) {
    cancelAnimationFrame(streamRaf);
    streamRaf = null;
  }
  if (streamCapture) {
    for (const track of streamCapture.getTracks()) track.stop();
    streamCapture = null;
  }
  video.srcObject = null;
  btnStop.disabled = true;
  btnStream.disabled = handTask === null || streamBusy;
  if (wasRunning) {
    if (reason) {
      log(reason);
      setStatus(reason);
    } else {
      log("stream stopped");
      setStatus("stream stopped");
    }
  }
  return wasRunning;
}

function setTaskButtonsEnabled(enabled: boolean) {
  btnStatic.disabled = !enabled;
  btnGesture.disabled = !enabled;
  btnStream.disabled = !enabled;
  btnStop.disabled = true;
}

async function loadHandImage(): Promise<ImageBitmap> {
  const blob = await fetch("/hand.jpg").then((r) => r.blob());
  return createImageBitmap(blob);
}

declare global {
  interface Window {
    __MP_PROBE?: boolean;
    __MP_PROBE_MODELS?: boolean;
    __MP_PROBE_DELEGATE?: string;
    __MP_PROBE_SOAK?: number;
    __MP_PROBE_PROFILE?: string;
  }
}

if (window.__MP_PROBE) {
  import("./probe").then((m) => m.runProbe());
} else {
  btnInit.onclick = async () => {
    if (initBusy) {
      log("init already in progress");
      return;
    }
    initBusy = true;
    btnInit.disabled = true;
    try {
      // Re-clicking init must not leak the previous task (or leave its stream running).
      if (handTask) {
        cleanupStream();
        try {
          await closeTask(handTask);
        } catch (e) {
          log("ERROR closing previous task: " + String(e));
        }
        handTask = null;
        setTaskButtonsEnabled(false);
      }
      const info = await init();
      log(`init ok: plugin v${info.version}, cache ${info.modelsDir}`);
      const status = await ensureModel("hand_landmarker", { onProgress: (p) => setStatus(`${p.name} ${Math.round((p.received / (p.total || 1)) * 100)}%`) });
      log(`model ${status.status}${status.source ? " from " + status.source : ""}: ${status.path} (${status.size} B)`);
      const t0 = performance.now();
      handTask = await createTask("hand_landmarker", { numHands: 2 });
      log(`task ${handTask.id} created on ${handTask.delegate}, warm-up ${handTask.warmupMs} ms, total ${Math.round(performance.now() - t0)} ms`);
      setTaskButtonsEnabled(true);
    } catch (e) {
      log("ERROR " + String(e));
      setStatus("init failed: " + String(e));
    } finally {
      initBusy = false;
      btnInit.disabled = false;
    }
  };

  btnStatic.onclick = async () => {
    if (!handTask) {
      log("init first");
      return;
    }
    if (streamOn) {
      log("stop the stream before running a static frame (processFrame rejects with MP_STREAM_RUNNING)");
      return;
    }
    try {
      const bmp = await loadHandImage();
      const t0 = performance.now();
      const r = await processFrame(handTask, bmp);
      log(`static: ${r.hands.length} hand(s) in ${Math.round(performance.now() - t0)} ms; first landmark ${JSON.stringify(r.hands[0]?.landmarks[0])}`);
      draw(bmp, bmp.width, bmp.height, r);
      bmp.close();
    } catch (e) {
      log("ERROR " + String(e));
      setStatus("static frame failed: " + String(e));
    }
  };

  // A <video> fed by a canvas that slides the hand photo around — no camera needed.
  btnStream.onclick = async () => {
    if (!handTask) {
      log("init first");
      return;
    }
    if (streamBusy) {
      log("stream start already in progress");
      return;
    }
    if (streamOn) {
      log("stream already running");
      return;
    }
    streamBusy = true;
    btnStream.disabled = true;
    try {
      const bmp = await loadHandImage();
      const src = document.createElement("canvas");
      src.width = 640;
      src.height = 480;
      const sctx = src.getContext("2d")!;
      let phase = 0;
      streamAnimating = true;
      const anim = () => {
        if (!streamAnimating) return;
        phase += 0.05;
        sctx.fillStyle = "#222";
        sctx.fillRect(0, 0, 640, 480);
        const s = 0.25, w = bmp.width * s, h = bmp.height * s;
        sctx.drawImage(bmp, 320 - w / 2 + Math.sin(phase) * 80, 240 - h / 2 + Math.cos(phase) * 40, w, h);
        streamRaf = requestAnimationFrame(anim);
      };
      anim();
      streamCapture = src.captureStream(30);
      video.srcObject = streamCapture;
      await video.play();

      let frames = 0;
      const t0 = performance.now();
      await startStream(handTask, video, (r) => {
        frames++;
        draw(video, video.videoWidth || src.width, video.videoHeight || src.height, r);
        if (frames % 30 === 0) setStatus(`${frames} frames, ${((frames / (performance.now() - t0)) * 1000).toFixed(1)} fps, ${r.hands.length} hand(s)`);
      }, {
        onError: (e) => {
          const err = toMediaPipeError(e);
          log(`stream frame error: ${err.message}`);
          cleanupStream(`stream stopped after error (${err.code})`);
        },
      });
      streamOn = true;
      btnStop.disabled = false;
      btnStream.disabled = true;
      log("stream started");
    } catch (e) {
      const err = toMediaPipeError(e);
      log("ERROR " + err.message);
      setStatus("stream failed: " + err.message);
      // A concurrent start on an already-streaming task must not tear down the running stream.
      if (err.code !== ErrorCodes.STREAM_RUNNING) cleanupStream();
    } finally {
      streamBusy = false;
      btnStream.disabled = handTask === null || streamOn;
      if (streamOn) btnStop.disabled = false;
    }
  };

  btnStop.onclick = () => {
    if (!handTask) return;
    if (!cleanupStream()) log("no stream was running");
  };

  btnGesture.onclick = async () => {
    if (!handTask) {
      log("init first");
      return;
    }
    if (gestureBusy) {
      log("gesture recognition already in progress");
      return;
    }
    gestureBusy = true;
    btnGesture.disabled = true;
    let g: Task<"gesture_recognizer"> | null = null;
    try {
      const status = await ensureModel("gesture_recognizer");
      log(`gesture model ${status.status}`);
      g = await createTask("gesture_recognizer", { numHands: 1 });
      const bmp = await loadHandImage();
      const r = await processFrame(g, bmp);
      log(`gesture: ${JSON.stringify(r.gestures)}`);
      bmp.close();
    } catch (e) {
      const err = toMediaPipeError(e);
      log("ERROR " + err.message);
      setStatus("gesture failed: " + err.message);
    } finally {
      if (g) {
        try {
          await closeTask(g);
        } catch (e) {
          log("ERROR closing gesture task: " + String(e));
        }
      }
      gestureBusy = false;
      btnGesture.disabled = handTask === null;
    }
  };

  window.addEventListener("beforeunload", () => {
    cleanupStream();
    void dispose();
  });
}
