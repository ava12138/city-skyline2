#!/usr/bin/env node
/*
 * Local workbench server: static Vite output + read-only plan API.
 * One Node process, zero runtime dependencies.
 */
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { gzipSync } from "node:zlib";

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
const DATA_DIR = join(PROJECT_ROOT, "data");
const MANIFEST_PATH = join(PROJECT_ROOT, "manifest.json");
const PROPOSALS_DIR = join(PROJECT_ROOT, ".plan", "proposals");
const PROPOSAL_ID_RE = /^[A-Za-z0-9._-]+$/;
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

const jsonCache = new Map();

function readJson(path) {
  const stat = statSync(path);
  const cached = jsonCache.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value;
  }
  const value = JSON.parse(readFileSync(path, "utf8"));
  jsonCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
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

const stateCache = new Map();
const STATE_FILES = ["manifest", "map", "strategy", "traffic", "zoning", "summary"];
const CONTENT_FILE = {
  map: join(CONTENT_DIR, "map.json"),
  strategy: join(CONTENT_DIR, "strategy.json"),
  traffic: join(CONTENT_DIR, "traffic.json"),
  zoning: join(CONTENT_DIR, "zoning.json"),
  summary: join(DATA_DIR, "summary.json"),
};
const ZONING_SHARDS = {
  blocks: join(CONTENT_DIR, "zoning.blocks.json"),
  facilities: join(CONTENT_DIR, "zoning.facilities.json"),
};

function readZoning() {
  const zoning = readJson(CONTENT_FILE.zoning);
  for (const [collection, path] of Object.entries(ZONING_SHARDS)) {
    if (existsSync(path)) zoning[collection] = readJson(path);
  }
  return zoning;
}

function readZoningFromDir(dir) {
  const zoning = { ...readJson(join(dir, "zoning.json")) };
  for (const collection of ["blocks", "facilities"]) {
    const shard = join(dir, `zoning.${collection}.json`);
    if (existsSync(shard)) zoning[collection] = readJson(shard);
  }
  return zoning;
}

function isValidProposalId(id) {
  return PROPOSAL_ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..");
}

function listProposals() {
  if (!existsSync(PROPOSALS_DIR)) return [];
  const proposals = [];
  for (const entry of readdirSync(PROPOSALS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isValidProposalId(entry.name)) continue;
    const dir = join(PROPOSALS_DIR, entry.name);
    const proposalPath = join(dir, "proposal.json");
    const contentPath = join(dir, "content");
    if (!existsSync(proposalPath) || !existsSync(contentPath)) continue;
    try {
      if (!statSync(contentPath).isDirectory()) continue;
      const stat = statSync(proposalPath);
      const doc = readJson(proposalPath);
      if (!doc || typeof doc !== "object") continue;
      proposals.push({
        id: entry.name,
        title: typeof doc.title === "string" ? doc.title : "",
        reason:
          typeof doc.reason === "string"
            ? doc.reason
            : typeof doc.summary === "string"
              ? doc.summary
              : "",
        createdAt:
          typeof doc.createdAt === "string"
            ? doc.createdAt
            : new Date(stat.mtimeMs).toISOString(),
        operationCount: Array.isArray(doc.operations) ? doc.operations.length : 0,
        hasPreview: existsSync(join(dir, "preview.png")),
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      /* skip malformed proposal entries */
    }
  }
  proposals.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return proposals;
}

function stateSignature(datasets) {
  return datasets
    .map((name) => {
      const paths = name === "manifest"
        ? [MANIFEST_PATH]
        : name === "zoning"
          ? [CONTENT_FILE.zoning, ...Object.values(ZONING_SHARDS).filter(existsSync)]
          : [CONTENT_FILE[name]];
      return name + ":" + paths.map((path) => {
        const stat = statSync(path);
        return `${stat.mtimeMs}:${stat.size}`;
      }).join(",");
    })
    .join("|");
}

function apiStateBody(datasets) {
  const signature = stateSignature(datasets);
  const cached = stateCache.get(datasets.join(","));
  if (cached && cached.signature === signature) return cached;
  const value = {};
  for (const name of datasets) {
    value[name] = name === "manifest"
      ? readJson(MANIFEST_PATH)
      : name === "zoning"
        ? readZoning()
        : readJson(CONTENT_FILE[name]);
  }
  const body = JSON.stringify(value);
  const entry = { signature, body, gzip: gzipSync(body) };
  stateCache.set(datasets.join(","), entry);
  return entry;
}

function requestedDatasets(url) {
  const include = url.searchParams.get("include");
  if (!include) return STATE_FILES;
  const requested = include.split(",").map((name) => name.trim()).filter((name) => STATE_FILES.includes(name));
  if (!requested.includes("manifest")) requested.unshift("manifest");
  return requested.length ? requested : STATE_FILES;
}

function sendState(res, req, url) {
  const datasets = requestedDatasets(url);
  const entry = apiStateBody(datasets);
  const acceptsGzip = /(?:^|,)\s*gzip\s*(?:,|$)/i.test(String(req.headers["accept-encoding"] || ""));
  if (acceptsGzip) {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Content-Encoding": "gzip",
      "Vary": "Accept-Encoding",
    });
    res.end(entry.gzip);
  } else {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(entry.body);
  }
}

function handleApi(req, res, url, pathname) {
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
    if (pathname === "/api/as-built") {
      const file = join(DATA_DIR, "carto-current.json");
      const snapshot = existsSync(file) ? readJson(file) : null;
      const map = readJson(join(CONTENT_DIR, "map.json"));
      if (!snapshot || snapshot.mapId !== map.mapId || snapshot.masterHash !== map.masterHash) {
        sendJson(res, null);
        return;
      }
      // Same-dated link table (tools/carto_links.py). The snapshot stays untouched; links ride along.
      let links = null;
      try {
        const linkFile = join(DATA_DIR, "carto-links.json");
        const candidate = existsSync(linkFile) ? readJson(linkFile) : null;
        if (candidate && candidate.exported === snapshot.roads.exported) links = candidate;
      } catch (error) {
        /* a broken link file must not break the observation view */
      }
      sendJson(res, links ? { ...snapshot, links } : snapshot);
      return;
    }
    if (pathname === "/api/state") {
      sendState(res, req, url);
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
    if (pathname === "/api/proposals") {
      sendJson(res, { proposals: listProposals() });
      return;
    }
    if (pathname.startsWith("/api/proposals/")) {
      const rest = pathname.slice("/api/proposals/".length);
      if (rest.endsWith("/preview.png")) {
        const id = rest.slice(0, -"/preview.png".length);
        if (!isValidProposalId(id)) {
          sendJson(res, { error: "invalid proposal id" }, 400);
          return;
        }
        const previewPath = join(PROPOSALS_DIR, id, "preview.png");
        if (!existsSync(previewPath) || !statSync(previewPath).isFile()) {
          sendJson(res, { error: "preview not found" }, 404);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(previewPath).pipe(res);
        return;
      }
      const id = rest;
      if (!isValidProposalId(id)) {
        sendJson(res, { error: "invalid proposal id" }, 400);
        return;
      }
      const dir = join(PROPOSALS_DIR, id);
      const proposalPath = join(dir, "proposal.json");
      const proposalContentDir = join(dir, "content");
      if (
        !existsSync(proposalPath) ||
        !existsSync(proposalContentDir) ||
        !statSync(proposalContentDir).isDirectory()
      ) {
        sendJson(res, { error: "proposal not found" }, 404);
        return;
      }
      sendJson(res, {
        proposal: readJson(proposalPath),
        cartoRoads: existsSync(join(dir, "carto-roads.json")) ? readJson(join(dir, "carto-roads.json")) : null,
        strategy: readJson(join(proposalContentDir, "strategy.json")),
        traffic: readJson(join(proposalContentDir, "traffic.json")),
        zoning: readZoningFromDir(proposalContentDir),
        hasPreview: existsSync(join(dir, "preview.png")),
      });
      return;
    }
    if (pathname.startsWith("/api/content/")) {
      const dataset = pathname.slice("/api/content/".length);
      if (!DATASETS.has(dataset)) {
        sendJson(res, { error: "unknown dataset" }, 404);
        return;
      }
      sendJson(res, dataset === "zoning" ? readZoning() : readJson(join(CONTENT_DIR, dataset + ".json")));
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

/**
 * The two map workbenches were merged into city.html.  Keep the old URLs alive
 * so renders/*, docs and bookmarks still resolve.
 */
const LEGACY_PAGES = new Map([
  ["/traffic.html", "/city.html?mode=traffic"],
  ["/zoning.html", "/city.html?mode=zoning"],
]);

function legacyRedirect(url, pathname, res) {
  const target = LEGACY_PAGES.get(pathname);
  if (!target) return false;
  const query = url.searchParams.toString();
  res.writeHead(302, {
    Location: target + (query ? `&${query}` : ""),
    "Cache-Control": "no-store",
  });
  res.end();
  return true;
}

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = decodeURIComponent(url.pathname);
  if (pathname.startsWith("/api/")) {
    handleApi(req, res, url, pathname);
    return;
  }
  if (legacyRedirect(url, pathname, res)) return;
  const file = safePath(req.url);
  if (!file || !existsSync(file)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404");
    return;
  }
  const stat = statSync(file);
  if (!stat.isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404");
    return;
  }
  const ext = extname(file).toLowerCase();
  const cacheControl = /^\/assets\/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(pathname)
    ? "public, max-age=31536000, immutable"
    : pathname.startsWith("/assets/")
      ? "public, max-age=3600"
      : "no-cache";
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": cacheControl,
    "ETag": etag,
  };
  if (req.headers["if-none-match"] === etag ||
      String(req.headers["if-none-match"] || "").replace(/^W\//, "").replace(/"/g, "") === etag.replace(/"/g, "")) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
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
let bound = false;
for (let attempt = 0; attempt < 20; attempt += 1) {
  try {
    await listen(port);
    bound = true;
    break;
  } catch (error) {
    // EADDRINUSE: someone is there. EACCES: Windows transiently reserves the
    // port (dynamic port ranges drift while Hyper-V is on). Both: try next.
    if (error.code !== "EADDRINUSE" && error.code !== "EACCES") throw error;
    port += 1;
  }
}
if (!bound) {
  console.error(`[xuantong] cannot listen on ${startPort}..${port} (EACCES/EADDRINUSE); Windows port ranges drift — retry the command`);
  process.exit(1);
}

const url = `http://127.0.0.1:${port}/`;
console.log(`[xuantong] workbench: ${url}`);
console.log(`[xuantong] api: ${url}api/state`);
console.log(`[xuantong] serving: ${root}`);
if (shouldOpen) openBrowser(url);

process.on("SIGINT", () => {
  server.close(() => process.exit(0));
});