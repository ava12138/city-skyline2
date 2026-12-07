import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

/**
 * The map workbench only needs the master map and the six interchange photos
 * at runtime.  Keep dist small; raw_tiles / 4K render source stay out of it.
 */
function copyRuntimeAssets(): Plugin {
  return {
    name: "copy-runtime-assets",
    closeBundle() {
      const out = resolve("dist/assets");
      mkdirSync(out, { recursive: true });
      cpSync(resolve("assets/interchanges"), resolve(out, "interchanges"), {
        recursive: true,
      });
    },
  };
}

/**
 * Dev-only read API.  Production uses tools/serve.mjs with the same endpoints,
 * so the frontend always talks to a plan backend rather than importing content.
 */
function planApiDev(): Plugin {
  const contentDir = resolve("content");
  const dataDir = resolve("data");
  const manifestPath = resolve("manifest.json");
  const datasets = new Set(["strategy", "traffic", "zoning", "lexicon"]);
  const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const readZoning = () => {
    const zoning = readJson(join(contentDir, "zoning.json"));
    for (const collection of ["blocks", "facilities"]) {
      const shard = join(contentDir, `zoning.${collection}.json`);
      if (existsSync(shard)) zoning[collection] = readJson(shard);
    }
    return zoning;
  };
  const sendJson = (res: any, value: any, status = 200) => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(value));
  };

  return {
    name: "plan-api-dev",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const pathname = decodeURIComponent(url.pathname);
        // city.html replaced traffic.html / zoning.html; keep old links working in dev.
        const legacy: Record<string, string> = {
          "/traffic.html": "/city.html?mode=traffic",
          "/zoning.html": "/city.html?mode=zoning",
        };
        if (legacy[pathname]) {
          const query = url.searchParams.toString();
          res.statusCode = 302;
          res.setHeader("Location", legacy[pathname] + (query ? `&${query}` : ""));
          res.setHeader("Cache-Control", "no-store");
          res.end();
          return;
        }
        if (!pathname.startsWith("/api/")) return next();
        try {
          if (pathname === "/api/state") {
            const all = ["manifest", "map", "strategy", "traffic", "zoning", "summary"] as const;
            const include = url.searchParams.get("include");
            const requested = include
              ? include.split(",").map((name) => name.trim()).filter((name) => (all as readonly string[]).includes(name))
              : [...all];
            if (include && !requested.includes("manifest")) requested.unshift("manifest");
            const value: Record<string, unknown> = {};
            for (const name of requested) {
              value[name] = name === "manifest"
                ? readJson(manifestPath)
                : name === "zoning"
                  ? readZoning()
                  : readJson(join(name === "summary" ? dataDir : contentDir, name + ".json"));
            }
            sendJson(res, value);
            return;
          }
          if (pathname === "/api/manifest") {
            sendJson(res, readJson(manifestPath));
            return;
          }
          if (pathname === "/api/map") {
            sendJson(res, readJson(join(contentDir, "map.json")));
            return;
          }
          if (pathname === "/api/maps") {
            const map = readJson(join(contentDir, "map.json"));
            sendJson(res, {
              active: map.mapId || "xuantong",
              cityName: map.cityName || "宣彤市",
              maps: [{ id: map.mapId || "xuantong", name: map.cityName || "宣彤市" }],
            });
            return;
          }
          if (pathname.startsWith("/api/content/")) {
            const dataset = pathname.slice("/api/content/".length);
            if (!datasets.has(dataset)) {
              sendJson(res, { error: "unknown dataset" }, 404);
              return;
            }
            sendJson(res, dataset === "zoning" ? readZoning() : readJson(join(contentDir, dataset + ".json")));
            return;
          }
          sendJson(res, { error: "not found" }, 404);
        } catch (error: any) {
          sendJson(res, { error: String(error?.message || error) }, 500);
        }
      });
    },
  };
}

export default defineConfig({
  base: "/",
  publicDir: false,
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(process.cwd(), "index.html"),
        city: resolve(process.cwd(), "city.html"),
      },
    },
  },
  plugins: [copyRuntimeAssets(), planApiDev()],
  server: {
    port: 5173,
    open: true,
  },
});
