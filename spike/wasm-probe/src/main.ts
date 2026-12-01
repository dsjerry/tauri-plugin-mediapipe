// A 路径探针：在 Tauri WKWebView 内跑 tasks-vision WASM HandLandmarker，测速后回传
import { FilesetResolver, HandLandmarker } from "@mediapipe/tasks-vision";
import { invoke } from "@tauri-apps/api/core";

const out = document.getElementById("out")!;
// 每一步都立刻 POST 到 vite 中间件（fire-and-forget），不依赖 Tauri IPC
const log = (s: string) => {
  out.textContent += s + "\n";
  console.log(s);
  fetch("/__report", { method: "POST", body: s }).catch(() => {});
};

async function main() {
  const report: Record<string, unknown> = { ua: navigator.userAgent };
  const gl = document.createElement("canvas").getContext("webgl2") || document.createElement("canvas").getContext("webgl");
  log("start; webgl=" + !!gl + "; ua=" + navigator.userAgent.slice(0, 80));
  try {
    let t = performance.now();
    log("loading fileset…");
    const fileset = await FilesetResolver.forVisionTasks("./wasm");
    log("fileset ok " + Math.round(performance.now() - t) + "ms");
    t = performance.now();
    const landmarker = await HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: "./hand_landmarker.task", delegate: "GPU" },
      runningMode: "VIDEO",
      numHands: 1,
    });
    report.loadMs = Math.round(performance.now() - t);
    report.delegate = "GPU";
    log("model ok " + report.loadMs + "ms");

    const c = document.createElement("canvas");
    c.width = 640; c.height = 480;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#c8c8c8"; ctx.fillRect(0, 0, 640, 480);
    ctx.fillStyle = "#b49678"; ctx.fillRect(220, 120, 200, 280);

    const lat: number[] = [];
    let ts = performance.now();
    for (let i = 0; i < 40; i++) {
      ts += 33.33;
      const t0 = performance.now();
      landmarker.detectForVideo(c, ts);
      lat.push(performance.now() - t0);
      await new Promise((r) => requestAnimationFrame(r));
      if (i === 0) log("first frame " + lat[0].toFixed(1) + "ms");
    }
    const warm = lat.slice(10).sort((a, b) => a - b);
    report.medianMs = +warm[Math.floor(warm.length / 2)].toFixed(2);
    report.p95Ms = +warm[Math.floor(warm.length * 0.95)].toFixed(2);
    report.fpsCap = +(1000 / report.medianMs).toFixed(1);
    log("RESULT " + JSON.stringify(report));
  } catch (e) {
    report.error = String(e);
    log("ERROR " + String(e) + " | stack=" + ((e as Error)?.stack ?? "").slice(0, 300));
  }
  invoke("report", { json: JSON.stringify(report) }).then(
    () => log("invoke ok"),
    (e) => log("INVOKE FAILED: " + String(e)),
  );
}

main();
