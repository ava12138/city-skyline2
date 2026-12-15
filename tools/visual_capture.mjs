#!/usr/bin/env node
/*
 * Deterministic screenshot matrix for rendering-migration checks.
 *
 *   node tools/visual_capture.mjs --out=.plan/visual/baseline
 *   # ... change the renderer ...
 *   node tools/visual_capture.mjs --out=.plan/visual/current
 *   python tools/visual_diff.py --baseline .plan/visual/baseline \
 *                               --current  .plan/visual/current
 *
 * Why: a renderer swap (SVG -> canvas) must prove "same picture, different
 * code".  Eyeballing 15 screenshots is unreliable; a fixed viewport + fixed
 * camera + fixed theme + PNG diff is not.  The matrix is small on purpose so it
 * can run on every stage of the migration.
 *
 * Options:
 *   --out=DIR        output folder (default .plan/visual/baseline)
 *   --matrix=core    core (3 modes x 3 phases) | full (+ dark, + zoom views)
 *   --port=NNNN      static server port (default 5811)
 *   --cdp=NNNN       CDP port (default 9491)
 *   --param=k=v      extra query param for every case, e.g. renderer=canvas
 *                    (capture the same matrix under another renderer; the
 *                    filenames stay identical so visual_diff can pair them)
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickPort } from "./net_port.mjs";

const args = process.argv.slice(2);
const arg = (name, fallback) => (args.find((a) => a.startsWith(`--${name}=`)) || `--${name}=${fallback}`).slice(name.length + 3);
const OUT = arg("out", ".plan/visual/baseline");
const MATRIX = arg("matrix", "core");
const APP_PORT = Number(arg("port", 5811));
const CDP_PORT_HINT = Number(arg("cdp", 9491));
let CDP_PORT = CDP_PORT_HINT;
const EXTRA_PARAMS = args.filter((a) => a.startsWith("--param=")).map((a) => a.slice(8));
const BASE = `http://127.0.0.1:${APP_PORT}`;
const VIEWPORT = { width: 1440, height: 900 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  for (const p of candidates) if (existsSync(p)) return p;
  return null;
}

async function waitForHttp(url, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error("timeout waiting for " + url);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.id) return;
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(JSON.stringify(msg.error)));
      else pending.resolve(msg.result);
    };
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || "eval failed");
    }
    return result.result.value;
  }
  async waitFor(expression, timeoutMs = 20000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        if (await this.eval(expression)) return;
      } catch {
        /* page still loading */
      }
      await sleep(50);
    }
    throw new Error("timeout waiting for: " + expression);
  }
}

function cases() {
  const core = [];
  for (const mode of ["integrated", "traffic", "zoning"]) {
    // light 用例必须显式声明 theme，否则跟随 OS 的 prefers-color-scheme，
    // 基线与重拍跨了系统主题就必然整屏 diff。
    for (const phase of [1, 3, 5]) core.push({ name: `${mode}-p${phase}-light`, mode, phase, theme: "light" });
  }
  if (MATRIX !== "full") return core;
  const extra = [
    { name: "integrated-p5-dark", mode: "integrated", phase: 5, theme: "dark" },
    { name: "traffic-p5-dark", mode: "traffic", phase: 5, theme: "dark" },
    { name: "integrated-p5-dark-zoning", mode: "zoning", phase: 5, theme: "dark" },
  ];
  for (const view of ["all", "p1", "s1", "s6"]) {
    extra.push({ name: `integrated-p5-view-${view}`, mode: "integrated", phase: 5, view });
  }
  return [...core, ...extra];
}

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log("[SKIP] no Edge/Chrome found; set CHROME_PATH");
    return;
  }
  mkdirSync(OUT, { recursive: true });
  const server = spawn(process.execPath, [join(process.cwd(), "tools", "serve.mjs"), `--port=${APP_PORT}`], { stdio: "ignore" });
  CDP_PORT = await pickPort(CDP_PORT_HINT);
  if (CDP_PORT !== CDP_PORT_HINT) console.log(`[INFO] CDP :${CDP_PORT_HINT} 不可用，改用 :${CDP_PORT}`);
  const profile = join(tmpdir(), "xuantong-visual-" + Date.now());
  mkdirSync(profile, { recursive: true });
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "--no-first-run",
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  const manifest = { capturedAt: new Date().toISOString(), viewport: VIEWPORT, matrix: MATRIX, params: EXTRA_PARAMS, shots: [] };
  try {
    await waitForHttp(BASE + "/");
    await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
    const page = list.find((t) => t.type === "page");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    const cdp = new Cdp(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: VIEWPORT.width,
      height: VIEWPORT.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-reduced-motion", value: "reduce" },
        // 锁死系统配色，防 OS 自动深色翻转污染 light 用例（theme 用例显式声明）
        { name: "prefers-color-scheme", value: "light" },
      ],
    });

    const build = await fetch(BASE + "/api/health").then((r) => r.json()).catch(() => ({}));
    manifest.buildId = build.buildId;
    manifest.contentHash = build.contentHash;

    for (const testCase of cases()) {
      const query = new URLSearchParams({ mode: testCase.mode, phase: String(testCase.phase), cap: testCase.name });
      for (const pair of EXTRA_PARAMS) {
        const [key, value = ""] = pair.split("=");
        query.set(key, value);
      }
      if (testCase.theme) query.set("theme", testCase.theme);
      await cdp.send("Page.navigate", { url: `${BASE}/city.html?${query.toString()}` });
      // Wait for THIS document (not the previous case) before reading the scene.
      await cdp.waitFor(`location.search.includes(${JSON.stringify(`cap=${testCase.name}`)}) && document.readyState === 'complete'`);
      await cdp.waitFor("document.querySelector('.app.is-ready') && document.querySelectorAll('#svg-main *').length > 20");
      if (testCase.view) {
        await cdp.eval(`(() => {
          const select = document.getElementById('view-select');
          if (!select) return false;
          select.value = ${JSON.stringify(testCase.view)};
          select.dispatchEvent(new Event('change'));
          return true;
        })()`);
        await cdp.waitFor(`document.getElementById('view-select')?.value === ${JSON.stringify(testCase.view)}`);
      }
      // Fonts, base image and the map layers must be settled before capture.
      await cdp.eval(`(async () => {
        if (document.fonts?.ready) await document.fonts.ready;
        const img = document.getElementById('img-master');
        if (img && !img.complete) await new Promise((r) => { img.onload = r; img.onerror = r; });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        // Settle past any residual transitions/animations (boot veil 160 ms,
        // phaseFade 280 ms) and keep the compositor ticking during the wait.
        await new Promise((resolve) => {
          const t0 = performance.now();
          const tick = () => (performance.now() - t0 < 700 ? requestAnimationFrame(tick) : resolve());
          requestAnimationFrame(tick);
        });
        return true;
      })()`);
      await sleep(450);
      const shot = await cdp.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      const file = join(OUT, `${testCase.name}.png`);
      writeFileSync(file, Buffer.from(shot.data, "base64"));
      manifest.shots.push({ name: testCase.name, mode: testCase.mode, phase: testCase.phase, theme: testCase.theme || "light", view: testCase.view || null });
      console.log("[OK]", testCase.name);
    }

    writeFileSync(join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2));
    console.log(`\ncaptured ${manifest.shots.length} shots -> ${OUT}`);
    console.log(`build ${manifest.buildId} · content ${String(manifest.contentHash).slice(0, 12)}…`);
    // A stale baseline silently makes every later diff meaningless.
    const marker = join(OUT, "..", "baseline.manifest.json");
    if (existsSync(marker) && MATRIX === "core") {
      const previous = JSON.parse(readFileSync(marker, "utf8"));
      if (previous.contentHash && manifest.contentHash && previous.contentHash !== manifest.contentHash) {
        console.log("[WARN] content hash differs from the recorded baseline; re-capture the baseline first");
      }
    }
    await cdp.send("Browser.close").catch(() => {});
  } finally {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    try {
      server.kill();
    } catch {
      /* ignore */
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});