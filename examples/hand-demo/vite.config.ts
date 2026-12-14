import { defineConfig } from "vite";

// Dev server must listen where tauri.conf.json's devUrl points: 127.0.0.1, not
// `localhost` (WKWebView resolves that to ::1 and gets a blank page).
//
// MP_PROBE=1 adds a /__report sink so the automated acceptance run in
// src/probe.ts can log back to the terminal without any desktop tooling.
function probeSink() {
  return {
    name: "mp-probe-sink",
    // Flags the page so main.ts starts the acceptance run without a query string
    // (the window opens the bare devUrl, so `?probe=1` cannot be passed through tauri.conf.json).
    transformIndexHtml() {
      const models = process.env.MP_PROBE_MODELS === "1";
      // "GPU" | "CPU" | null (null = plugin default). CI on headless
      // WebKitGTK forces "CPU": the GPU delegate needs WebGL2, which the
      // headless Linux WebView does not provide.
      const delegate =
        process.env.MP_PROBE_DELEGATE === "CPU" || process.env.MP_PROBE_DELEGATE === "GPU"
          ? process.env.MP_PROBE_DELEGATE
          : null;
      const soak = Number(process.env.MP_PROBE_SOAK ?? "");
      // "default" = the macOS-calibrated budgets; "ci" = hardware-independent
      // budgets for shared CI runners. See src/probe.ts.
      const profile = process.env.MP_PROBE_PROFILE === "ci" ? "ci" : "default";
      return [
        {
          tag: "script",
          children:
            `window.__MP_PROBE = true; window.__MP_PROBE_MODELS = ${models}; ` +
            `window.__MP_PROBE_DELEGATE = ${JSON.stringify(delegate)}; ` +
            `window.__MP_PROBE_PROFILE = ${JSON.stringify(profile)}; ` +
            `window.__MP_PROBE_SOAK = ${Number.isFinite(soak) && soak > 0 ? soak : null};`,
          injectTo: "head-prepend" as const,
        },
      ];
    },
    configureServer(server: any) {
      server.middlewares.use("/__report", (req: any, res: any) => {
        let body = "";
        req.on("data", (c: any) => (body += c));
        req.on("end", () => {
          console.log("REPORT: " + body);
          res.end("ok");
        });
      });
    },
  };
}

export default defineConfig({
  plugins: process.env.MP_PROBE === "1" ? [probeSink()] : [],
  // The package resolves its WASM runtime via `new URL("./wasm/…", import.meta.url)`;
  // pre-bundling would rewrite that path. Production builds need no config.
  optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] },
  // Dev-only: the package is linked via `file:` into this repo's guest-js/, which
  // sits outside the app root. An npm-installed package lives in node_modules and needs nothing.
  server: { host: "127.0.0.1", port: 5173, strictPort: true, fs: { allow: [".", "../../guest-js"] } },
});
