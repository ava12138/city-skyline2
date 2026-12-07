#!/usr/bin/env node
/*
 * Local workbench server: static Vite output + read-only plan API.
 * One Node process, zero runtime dependencies.
 */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const PROJECT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const root = resolve(
  (args.find((a) => a.startsWith("--dir=")) || `--dir=${join(PROJECT_ROOT, "dist")}`).slice(
    "--dir=".length
  )
);
const portArg = args.find((a) => a.startsWith("--port="));
const startPort = Number(portArg ? portArg.slice("--port=".length) : process.env.PORT || 5755);
const shouldOpen = args.includes("--open");

const CONTENT_DIR = join(PROJECT_ROOT, "content");
const MANIFEST_PATH = join(PROJECT_ROOT, "manifest.json");
const DATASETS = new Set(["strategy", "traffic", "zoning", "lexicon"]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

if (!existsSync(join(root, "index.html"))) {
  console.error(`[xuantong] ${root} has no index.html. Run: npm run build`);
  process.exit(1);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function sendJson(res, value, status = 200) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

function apiState() {
  return {
    manifest: readJson(MANIFEST_PATH),
    map: readJson(join(CONTENT_DIR, "map.json")),
    strategy: readJson(join(CONTENT_DIR, "strategy.json")),
    traffic: readJson(join(CONTENT_DIR, "traffic.json")),
    zoning: readJson(join(CONTENT_DIR, "zoning.json")),
  };
}

function handleApi(req, res, pathname) {
  try {
    if (pathname === "/api/health") {
      const manifest = readJson(MANIFEST_PATH);
      sendJson(res, {
        ok: true,
        contentHash: manifest.contentHash,
        buildId: manifest.buildId,
      });
      return;
    }
    if (pathname === "/api/state") {
      sendJson(res, apiState());
      return;
    }
    if (pathname === "/api/manifest") {
      sendJson(res, readJson(MANIFEST_PATH));
      return;
    }
    if (pathname === "/api/map") {
      sendJson(res, readJson(join(CONTENT_DIR, "map.json")));
      return;
    }
    if (pathname === "/api/maps") {
      const map = readJson(join(CONTENT_DIR, "map.json"));
      sendJson(res, {
        active: map.mapId || "xuantong",
        cityName: map.cityName || "宣彤市",
        maps: [
          {
            id: map.mapId || "xuantong",
            name: map.cityName || "宣彤市",
            masterHash: map.masterHash,
            source: map.source,
          },
        ],
      });
      return;
    }
    if (pathname.startsWith("/api/content/")) {
      const dataset = pathname.slice("/api/content/".length);
      if (!DATASETS.has(dataset)) {
        sendJson(res, { error: "unknown dataset" }, 404);
        return;
      }
      sendJson(res, readJson(join(CONTENT_DIR, dataset + ".json")));
      return;
    }
    sendJson(res, { error: "not found" }, 404);
  } catch (error) {
    sendJson(res, { error: String(error.message || error) }, 500);
  }
}

function safePath(urlPath) {
  let pathname = decodeURIComponent((urlPath || "/").split("?")[0].split("#")[0]);
  if (pathname === "/") pathname = "/index.html";
  let file = normalize(join(root, pathname));
  if (!file.startsWith(root + sep) && file !== root) return null;
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file) && !extname(file) && existsSync(file + ".html")) file += ".html";
  return file;
}

const server = createServer((req, res) => {
  const pathname = decodeURIComponent((req.url || "/").split("?")[0]);
  if (pathname.startsWith("/api/")) {
    handleApi(req, res, pathname);
    return;
  }
  const file = safePath(req.url);
  if (!file || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404");
    return;
  }
  res.writeHead(200, {
    "Content-Type": MIME[extname(file).toLowerCase()] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
});

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    /* printed URL is enough */
  }
}

async function listen(port) {
  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.removeListener("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

let port = startPort;
for (let attempt = 0; attempt < 20; attempt += 1) {
  try {
    await listen(port);
    break;
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    port += 1;
  }
}

const url = `http://127.0.0.1:${port}/`;
console.log(`[xuantong] workbench: ${url}`);
console.log(`[xuantong] api: ${url}api/state`);
console.log(`[xuantong] serving: ${root}`);
if (shouldOpen) openBrowser(url);

process.on("SIGINT", () => {
  server.close(() => process.exit(0));
});
