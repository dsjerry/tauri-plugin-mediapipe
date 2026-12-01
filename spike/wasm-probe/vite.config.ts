import { defineConfig } from "vite";

// 探针用：把页面 POST /__report 的内容打到 stdout（cargo tauri dev 会转发 beforeDevCommand 的输出）
function reportEcho() {
  return {
    name: "report-echo",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        console.log("REQ: " + req.method + " " + req.url);
        next();
      });
      server.middlewares.use("/__report", (req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          console.log("REPORT: " + body);
          res.end("ok");
        });
      });
    },
  };
}

export default defineConfig({
  plugins: [reportEcho()],
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
});
