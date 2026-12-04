// THROWAWAY #1659. Local fixture server only; never loads Patchy auth, MCP, or integrations.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";

if (process.env.NODE_ENV === "production") {
  throw new Error("This throwaway prototype runs locally in development only.");
}
const root = new URL("../scenarios/multiplayer-prototype/files/", import.meta.url);
const port = Number(process.env.PROTOTYPE_PORT || 4189);
const url = `http://127.0.0.1:${port}/patches/release-review?variant=A`;
const routes = {
  "/patches/release-review": [new URL("release-review.html", root), "text/html; charset=utf-8"],
  "/prototype.css": [new URL("prototype.css", root), "text/css; charset=utf-8"],
  "/prototype.js": [new URL("prototype.js", root), "text/javascript; charset=utf-8"],
  "/fonts/Geist.woff2": [new URL("../packages/core/fonts/Geist-Variable.woff2", import.meta.url), "font/woff2"],
  "/fonts/GeistMono.woff2": [new URL("../packages/core/fonts/GeistMono-Variable.woff2", import.meta.url), "font/woff2"]
};
const server = createServer(async (req, res) => {
  const path = new URL(req.url, url).pathname;
  if (path === "/") { res.writeHead(302, { Location: "/patches/release-review?variant=A" }); res.end(); return; }
  const route = routes[path];
  if (!route) { res.writeHead(404); res.end("Local prototype: route not found"); return; }
  try {
    const bytes = await readFile(route[0]);
    res.writeHead(200, {
      "Content-Type": route[1], "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    });
    res.end(bytes);
  } catch { res.writeHead(500); res.end("Prototype asset missing"); }
});
server.listen(port, "127.0.0.1", () => {
  console.log(`Throwaway multiplayer UI: ${url}\nA = inline · B = side panel · C = activity timeline\nAll data is simulated. Ctrl+C stops the server.`);
  if (!process.argv.includes("--no-open")) {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawn(cmd, [url], { stdio: "ignore" }).on("error", () => console.log(`Open ${url}`));
  }
});
server.on("error", error => {
  console.error(error.code === "EADDRINUSE" ? `Port ${port} is in use. Open ${url} if this prototype is already running, or set PROTOTYPE_PORT.` : error.message);
  process.exitCode = 1;
});
