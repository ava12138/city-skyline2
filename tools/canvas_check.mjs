#!/usr/bin/env node
/*
 * canvas_check.mjs — strict 1:1 fidelity gate for the Canvas scene renderer.
 *
 * Why this exists (docs/CITY_CANVAS_RENDER_GUIDE.md §8): screen-level
 * visual:diff compares composited screenshots through the CSS-transformed
 * #stage.  Under headless --disable-gpu, merely showing the #scene-canvas
 * box changes the rasterization scale of its siblings (measured ~1% edge
 * noise), so a screenshot diff can NOT prove "canvas paint == svg paint".
 *
 * This tool compares at 1:1 map units instead:
 *   1. load ?renderer=svg, extract ONLY the layer groups that the canvas
 *      took over (.strategy-overlay + .block-layer in Stage 1), serialize
 *      them into a standalone 1600x1600 SVG, rasterize through <img>
 *      => reference bitmap (what SVG draws, no stage transform);
 *   2. load ?renderer=canvas, read back #scene-canvas ImageData
 *      (the canvas draws strategy+blocks exactly at 1600 units);
 *   3. per-channel diff with tolerance; report changed px / bbox.
 *
 * Usage:
 *   node tools/canvas_check.mjs [--tol=12] [--port=5851] [--cdp=9531]
 * Exit 1 when a case exceeds --max-changed (default 0.5% of 1600²… per case).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickPort } from "./net_port.mjs";

const args = process.argv.slice(2);
const arg = (name, fallback) => (args.find((a) => a.startsWith(`--${name}=`)) || `--${name}=${fallback}`).slice(name.length + 3);
const APP_PORT = Number(arg("port", 6100));
const CDP_PORT_HINT = Number(arg("cdp", 9631));
let CDP_PORT = CDP_PORT_HINT;
const TOL = Number(arg("tol", 12));
const MAX_RATIO = Number(arg("max-ratio", 0.015));
const OUT = arg("out", ".plan/visual/canvas-check");
const BASE = `http://127.0.0.1:${APP_PORT}`;
let BASE_URL = BASE;
const SIZE = 1600;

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
    this.errors = [];
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === "Runtime.exceptionThrown") this.errors.push(msg.params.exceptionDetails?.exception?.description || "exception");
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
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || "eval failed");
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

// The SVG groups whose paint duty the canvas has taken over, in paint order.
const REF_SELECTORS = ["strategy-overlay", "block-layer", "feature-layer", "all-stops-layer"];

async function rasterSvg(cdp) {
  const REF_IGNORE = "g.ic-glyph, g.reserve-badge, g.route-shield"; // 这些留在 SVG，位图不负责
  return cdp.eval(`(async () => {
    const svg = document.getElementById('svg-main');
    const parts = [];
    ${JSON.stringify(REF_SELECTORS)}.forEach((cls) => {
      svg.querySelectorAll('g.' + cls).forEach((g) => {
        const clone = g.cloneNode(true);
        clone.querySelectorAll(${JSON.stringify(REF_IGNORE)}).forEach((n) => n.remove());
        // 独立 SVG 文档拿不到页面 CSS（.skeleton/.has-selection dim 等）。
        // 根组补一次祖先链 opacity；每个节点只内联自身 computed opacity，
        // 否则父组与子节点会双乘。
        const chain = (function ancestorsOpacity(el) {
          let a = 1;
          const p = el.parentElement;
          if (p && p.id !== 'svg-main') a = (parseFloat(getComputedStyle(p).opacity) || 1) * ancestorsOpacity(p);
          return a;
        })(g);
        (function inlineOpacity(orig, copy, isRoot) {
          if (orig.nodeType === 1) {
            const own = parseFloat(getComputedStyle(orig).opacity) || 1;
            const val = isRoot ? own * chain : own;
            if (val < 0.999) copy.setAttribute("opacity", String(val));
            const kc = copy.children, ko = orig.children;
            for (let i = 0; i < kc.length; i++) inlineOpacity(ko[i], kc[i], false);
          }
        })(g, clone, true);
        parts.push(clone.outerHTML);
      });
    });
    const doc = '<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">' + parts.join('') + '</svg>';
    const img = new Image();
    const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(doc);
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error('svg raster failed')); img.src = url; });
    const c = document.createElement('canvas');
    c.width = ${SIZE}; c.height = ${SIZE};
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, ${SIZE}, ${SIZE}).data;
    let sig = 0; for (let i = 3; i < d.length; i += 4) sig = (sig + d[i] * ((i >> 2) % 7 + 1)) % 2147483647;
    return JSON.stringify({ pairs: lz(d), sig, groups: parts.length });
    function lz(bytes) { const out = []; let i = 0; while (i < bytes.length) { const v = bytes[i]; let n = 1; while (i + n < bytes.length && bytes[i + n] === v && n < 255) n++; out.push(n, v); i += n; } return out; }
  })()`);
}

async function rasterCanvas(cdp) {
  return cdp.eval(`(() => {
    const c = document.getElementById('scene-canvas');
    if (!c) return null;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    if (c.width !== ${SIZE}) throw new Error('unexpected canvas backing ' + c.width);
    function lz(bytes) { const out = []; let i = 0; while (i < bytes.length) { const v = bytes[i]; let n = 1; while (i + n < bytes.length && bytes[i + n] === v && n < 255) n++; out.push(n, v); i += n; } return out; }
    let sig = 0; for (let i = 3; i < d.length; i += 4) sig = (sig + d[i] * ((i >> 2) % 7 + 1)) % 2147483647;
    return JSON.stringify({ pairs: lz(d), sig });
  })()`);
}

function diffRle(refBytes, testBytes, tol) {
  const a = Array.from(refBytes);
  const b = Array.from(testBytes);
  let changed = 0;
  let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1;
  const W = SIZE;
  let maxDelta = 0;
  for (let p = 0, px = 0; p < a.length; p += 4, px++) {
    const d = Math.max(Math.abs(a[p] - b[p]), Math.abs(a[p + 1] - b[p + 1]), Math.abs(a[p + 2] - b[p + 2]), Math.abs(a[p + 3] - b[p + 3]));
    if (d > maxDelta) maxDelta = d;
    if (d > tol) {
      changed += 1;
      const x = px % W;
      const y = (px / W) | 0;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return { changed, bbox: changed ? [minX, minY, maxX + 1, maxY + 1] : null, maxDelta };
}

function decodeRle(pairs) {
  const total = SIZE * SIZE * 4;
  const out = new Uint8Array(total);
  let o = 0;
  for (let i = 0; i < pairs.length && o < total; i += 2) {
    const n = Math.min(pairs[i], total - o);
    out.fill(pairs[i + 1], o, o + n);
    o += n;
  }
  return out;
}

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log("[SKIP] no Edge/Chrome found; set CHROME_PATH");
    return;
  }
  mkdirSync(OUT, { recursive: true });
  const server = spawn(process.execPath, [join(process.cwd(), "tools", "serve.mjs"), `--port=${APP_PORT}`], { stdio: ["ignore", "pipe", "ignore"] });
  let serverOut = "";
  server.stdout.on("data", (d) => { serverOut += String(d); });
  // serve.mjs retries EACCES/EADDRINUSE to the next port; follow its choice.
  let base = BASE;
  const end = Date.now() + 20000;
  let up = false;
  while (Date.now() < end && !up) {
    const m = /workbench: http:\/\/127\.0\.0\.1:(\d+)\/?/.exec(serverOut);
    if (m) {
      base = `http://127.0.0.1:${m[1]}/`;
      try { up = (await fetch(base + "api/health")).ok; } catch { up = false; }
    }
    if (!up) await sleep(100);
  }
  if (!up) throw new Error("serve.mjs did not come up; output: " + serverOut);
  BASE_URL = base;
  CDP_PORT = await pickPort(CDP_PORT_HINT);
  if (CDP_PORT !== CDP_PORT_HINT) console.log(`[INFO] CDP :${CDP_PORT_HINT} 不可用，改用 :${CDP_PORT}`);
  const profile = join(tmpdir(), "xuantong-ccanvas-" + Date.now());
  mkdirSync(profile, { recursive: true });
  const child = spawn(
    browser,
    ["--headless=new", "--disable-gpu", "--no-first-run", "--force-device-scale-factor=1", `--window-size=1440,900`, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, "about:blank"],
    { stdio: "ignore" }
  );
  const results = [];
  let cdp;
  try {
    await waitForHttp(`${BASE_URL}api/health`);
    await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
    const ws = new WebSocket(list.find((t) => t.type === "page").webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    cdp = new Cdp(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });

    const cases = [];
    for (const mode of ["integrated", "zoning"]) for (const phase of [1, 3, 5]) cases.push({ mode, phase, view: "all" });
    cases.push({ mode: "integrated", phase: 5, view: "s6" });

    for (const testCase of cases) {
      const name = `${testCase.mode}-p${testCase.phase}${testCase.view !== "all" ? "-" + testCase.view : ""}`;
      const switchView = testCase.view !== "all"
        ? `(() => { const s = document.getElementById('view-select'); if (!s) return false; s.value = ${JSON.stringify(testCase.view)}; s.dispatchEvent(new Event('change')); return s.value === ${JSON.stringify(testCase.view)}; })()`
        : null;
      // --- reference: svg mode DOM layers rasterized 1:1 ---
      await cdp.send("Page.navigate", { url: `${BASE_URL}city.html?mode=${testCase.mode}&phase=${testCase.phase}&renderer=svg` });
      await cdp.waitFor("document.querySelector('.app.is-ready') && window.__cityPickables && window.__cityPickables().blocks.length > 0");
      if (switchView) await cdp.waitFor(switchView);
      await cdp.eval(`(async () => { if (document.fonts?.ready) await document.fonts.ready; return true; })()`);
      await sleep(350);
      const ref = JSON.parse(await rasterSvg(cdp));
      // --- test: canvas mode ---
      await cdp.send("Page.navigate", { url: `${BASE_URL}city.html?mode=${testCase.mode}&phase=${testCase.phase}&renderer=canvas` });
      await cdp.waitFor("document.querySelector('.app.is-ready') && window.__cityRenderer && window.__cityRenderer() === 'canvas' && document.getElementById('scene-canvas').width === " + SIZE);
      if (switchView) await cdp.waitFor(switchView);
      await sleep(350);
      const testRaw = await rasterCanvas(cdp);
      if (!testRaw) throw new Error(name + ": no #scene-canvas pixels");
      const test = JSON.parse(testRaw);

      const refBytes = decodeRle(ref.pairs);
      const testBytes = decodeRle(test.pairs);
      const res = diffRle(refBytes, testBytes, TOL);
      const ratio = res.changed / (SIZE * SIZE);
      res.name = name;
      res.ratio = ratio;
      res.sigRef = ref.sig;
      res.sigTest = test.sig;
      res.verdict = ratio <= MAX_RATIO ? "ok" : "FAIL";
      results.push(res);
      console.log(`${name.padEnd(22)} changed=${String(res.changed).padStart(7)} ratio=${(ratio * 100).toFixed(3)}% bbox=${JSON.stringify(res.bbox)} maxd=${res.maxDelta} ${res.verdict}`);
    }
    writeFileSync(join(OUT, "report.json"), JSON.stringify({ tol: TOL, maxRatio: MAX_RATIO, results }, null, 2));
    const fails = results.filter((r) => r.verdict === "FAIL");
    console.log(fails.length ? `\n[FAIL] ${fails.map((f) => f.name).join(", ")}` : "\n[OK] canvas paint matches svg reference");
    process.exitCode = fails.length ? 1 : 0;
    await cdp.send("Browser.close").catch(() => {});
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    try { server.kill(); } catch { /* ignore */ }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
