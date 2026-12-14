/**
 * Minimal consumer of tauri-plugin-mediapipe. Four buttons, in the order a
 * real app would call things. `?probe=1` runs the automated acceptance script
 * in ./probe.ts instead of wiring the buttons.
 */
import {
  closeTask,
  createTask,
  dispose,
  ensureModel,
  init,
  processFrame,
  startStream,
  stopStream,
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

if ((window as Window).__MP_PROBE || new URLSearchParams(location.search).has("probe")) {
  import("./probe").then((m) => m.runProbe());
} else {
  document.getElementById("btn-init")!.onclick = async () => {
    try {
      const info = await init();
      log(`init ok: plugin v${info.version}, cache ${info.modelsDir}`);
      const status = await ensureModel("hand_landmarker", { onProgress: (p) => setStatus(`${p.name} ${Math.round((p.received / (p.total || 1)) * 100)}%`) });
      log(`model ${status.status}${status.source ? " from " + status.source : ""}: ${status.path} (${status.size} B)`);
      const t0 = performance.now();
      handTask = await createTask("hand_landmarker", { numHands: 2 });
      log(`task ${handTask.id} created on ${handTask.delegate}, warm-up ${handTask.warmupMs} ms, total ${Math.round(performance.now() - t0)} ms`);
      (document.getElementById("btn-static") as HTMLButtonElement).disabled = false;
      (document.getElementById("btn-stream") as HTMLButtonElement).disabled = false;
      (document.getElementById("btn-gesture") as HTMLButtonElement).disabled = false;
    } catch (e) {
      log("ERROR " + String(e));
    }
  };

  document.getElementById("btn-static")!.onclick = async () => {
    const bmp = await loadHandImage();
    const t0 = performance.now();
    const r = await processFrame(handTask!.id, bmp);
    log(`static: ${r.hands.length} hand(s) in ${Math.round(performance.now() - t0)} ms; first landmark ${JSON.stringify(r.hands[0]?.landmarks[0])}`);
    draw(bmp, bmp.width, bmp.height, r);
  };

  // A <video> fed by a canvas that slides the hand photo around — no camera needed.
  document.getElementById("btn-stream")!.onclick = async () => {
    const bmp = await loadHandImage();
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
    video.srcObject = src.captureStream(30);
    await video.play();

    let frames = 0; const t0 = performance.now();
    await startStream(handTask!.id, video, (r) => {
      frames++;
      draw(video, video.videoWidth, video.videoHeight, r);
      if (frames % 30 === 0) setStatus(`${frames} frames, ${((frames / (performance.now() - t0)) * 1000).toFixed(1)} fps, ${r.hands.length} hand(s)`);
    });
    streamOn = true;
    (document.getElementById("btn-stop") as HTMLButtonElement).disabled = false;
    log("stream started");
  };

  document.getElementById("btn-stop")!.onclick = () => {
    if (streamOn && stopStream(handTask!.id)) log("stream stopped");
    streamOn = false;
  };

  document.getElementById("btn-gesture")!.onclick = async () => {
    const status = await ensureModel("gesture_recognizer");
    log(`gesture model ${status.status}`);
    const g = await createTask("gesture_recognizer", { numHands: 1 });
    const bmp = await loadHandImage();
    const r = await processFrame(g, bmp);
    log(`gesture: ${JSON.stringify(r.gestures)}`);
    await closeTask(g.id);
  };

  window.addEventListener("beforeunload", () => dispose());
}
