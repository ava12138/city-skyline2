#!/usr/bin/env node
/*
 * Local performance benchmark for the three-page workbench.
 * Starts the static server, drives headless Edge/Chrome through CDP, and
 * reports navigation, phase-switch, selection and wheel-zoom timings.
 *
 * Usage: node tools/perf_bench.mjs [--out=.plan/perf/latest.json] [--label=baseline]
 *        [--query=renderer=canvas|svg] [--gpu]
 *
 * ⚠️ 渲染器是 canvas 时，默认的 --disable-gpu（软件光栅）会**严重高估** canvas 的
 * 位图 blit 成本：同一构建软件光栅下综合模式切阶段 76 ms、选中重画 70 ms，开 GPU
 * 后是 8.7 ms / 11 ms（同时 svg 模式是 21.7 / 33 ms）。所以比较渲染器、或判断
 * "交互卡不卡"时加 --gpu；只在需要逐像素确定性时用软件光栅。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pickPort } from "./net_port.mjs";

const APP_PORT = Number(process.env.PERF_PORT || 5770);
const CDP_PORT_HINT = Number(process.env.PERF_CDP_PORT || 9444);
const BASE = `http://127.0.0.1:${APP_PORT}`;
const args = process.argv.slice(2);
const label = (args.find((a) => a.startsWith("--label=")) || "--label=run").slice(8);
/** 见文件头：canvas 渲染器的时延只有开 GPU 才代表真实交互体验。 */
const USE_GPU = args.includes("--gpu");
const outFile = (args.find((a) => a.startsWith("--out=")) || "--out=.plan/perf/latest.json").slice(6);
// Append extra query params to every city URL, e.g. --query=renderer=canvas.
const EXTRA_QUERY = (args.find((a) => a.startsWith("--query=")) || "").slice(8);
const cityUrl = (path) => {
  if (!EXTRA_QUERY) return BASE + path;
  return BASE + path + (path.includes("?") ? "&" : "?") + EXTRA_QUERY;
};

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHttp(url, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up */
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
      if (msg.id) {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        if (msg.error) pending.reject(new Error(JSON.stringify(msg.error)));
        else pending.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails || {};
        this.errors.push("exception: " + (d.exception?.description || d.text || "unknown"));
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        this.errors.push("console.error: " + msg.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
      }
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
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const d = result.exceptionDetails;
      throw new Error("eval failed: " + (d.exception?.description || d.text || expression));
    }
    return result.result.value;
  }

  async waitFor(expression, timeoutMs = 20000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        if (await this.eval(expression)) return;
      } catch {
        /* not ready */
      }
      await sleep(25);
    }
    throw new Error("timeout waiting for: " + expression);
  }
}

async function openCdp(port) {
  const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("no page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  return new Cdp(ws);
}

const INIT_SCRIPT = `
(() => {
  window.__perf = { longTasks: [], paints: [] };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__perf.longTasks.push({ start: entry.startTime, dur: entry.duration });
    }).observe({ type: "longtask", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === "first-contentful-paint") window.__perf.paints.push(entry.startTime);
      }
    }).observe({ type: "paint", buffered: true });
  } catch {}
})();
`;

const FRAME = `() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`;

/**
 * Selection is a pointer gesture now (press then release under the 4px drag
 * threshold), so a bare `mousedown` on a shape no longer selects anything.
 * Dispatch the real flow at the element's on-screen centre instead.
 */
const PICK = `((el) => {
  if (!el) return;
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const vp = document.getElementById('viewport');
  const ev = (type) => new PointerEvent(type, {
    bubbles: true, button: 0, clientX: cx, clientY: cy, pointerId: 1, pointerType: 'mouse', isPrimary: true,
  });
  vp.dispatchEvent(ev('pointerdown'));
  window.dispatchEvent(ev('pointerup'));
})`;

function metric(result, key, value, unit = "ms") {
  result.metrics.push({ page: result.page, scenario: result.scenario, key, value: Math.round(value * 10) / 10, unit });
}

async function measureNav(cdp, name, url, ready) {
  await cdp.send("Page.navigate", { url });
  const start = Date.now();
  await cdp.waitFor(ready);
  const readyMs = Date.now() - start;
  const nav = await cdp.eval(`(() => {
    const n = performance.getEntriesByType("navigation")[0] || {};
    const p = Object.fromEntries(performance.getEntriesByType("paint").map(e => [e.name, e.startTime]));
    return {
      ttfb: n.responseStart, responseEnd: n.responseEnd, dcl: n.domContentLoadedEventEnd,
      load: n.loadEventEnd, fcp: p["first-contentful-paint"] || 0,
      longTasks: (window.__perf?.longTasks || []).map(x => x.dur),
      nodes: document.querySelectorAll("*").length,
      svgNodes: document.querySelectorAll("#svg-main *").length,
    };
  })()`);
  return { name, readyMs, ...nav };
}

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log("[SKIP] no Edge/Chrome found; set CHROME_PATH");
    return;
  }
  const server = spawn(process.execPath, [join(process.cwd(), "tools", "serve.mjs"), `--port=${APP_PORT}`], {
    stdio: "ignore",
  });
  const CDP_PORT = await pickPort(CDP_PORT_HINT);
  if (CDP_PORT !== CDP_PORT_HINT) console.log(`[INFO] CDP :${CDP_PORT_HINT} 不可用，改用 :${CDP_PORT}`);
  const profile = join(tmpdir(), "xuantong-perf-" + Date.now());
  mkdirSync(profile, { recursive: true });
  const child = spawn(
    browser,
    [
      "--headless=new",
      ...(USE_GPU ? ["--enable-gpu-rasterization", "--ignore-gpu-blocklist"] : ["--disable-gpu"]),
      "--no-first-run",
      "--window-size=1440,900",
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  const result = { label, when: new Date().toISOString(), navigations: [], interactions: [], metrics: [] };
  let cdp;
  try {
    await waitForHttp(BASE + "/");
    await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);
    cdp = await openCdp(CDP_PORT);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: INIT_SCRIPT });
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });

    // Full page-load sequence, as a user switching tabs would do.
    const pages = [
      ["index", "/", "document.querySelectorAll('#svg-main path[data-feature-id]').length >= 9"],
      ["city-traffic", "/city.html?mode=traffic", "window.__cityPickables && window.__cityPickables().traffic.length > 10"],
      ["city-zoning", "/city.html?mode=zoning", "window.__cityPickables && window.__cityPickables().blocks.length > 10"],
      ["city-integrated", "/city.html?mode=integrated", "window.__cityPickables && window.__cityPickables().blocks.length > 10"],
      ["index", "/", "document.querySelectorAll('#svg-main path[data-feature-id]').length >= 9"],
      ["city-integrated", "/city.html?mode=integrated", "window.__cityPickables && window.__cityPickables().blocks.length > 10"],
    ];
    for (const [name, path, ready] of pages) {
      result.page = name;
      const nav = await measureNav(cdp, name, name === "index" ? BASE + path : cityUrl(path), ready);
      result.navigations.push(nav);
    }

    // Traffic mode interactions.
    result.page = "city-traffic";
    await cdp.send("Page.navigate", { url: cityUrl("/city.html?mode=traffic&phase=5") });
    await cdp.waitFor("window.__cityPickables && window.__cityPickables().traffic.length > 10");
    await cdp.eval("localStorage.clear()").catch(() => {});
    const traffic = await cdp.eval(`(async () => {
      const frame = ${FRAME};
      const out = {};
      const phase = async (p) => {
        const btn = document.querySelector('#phase-group button[data-phase="' + p + '"]');
        const t0 = performance.now();
        btn.click();
        const sync = performance.now() - t0;
        await frame();
        return { sync, paint: performance.now() - t0 };
      };
      const time = async (fn) => {
        const t0 = performance.now();
        fn();
        const sync = performance.now() - t0;
        await frame();
        return { sync, paint: performance.now() - t0 };
      };
      out.phase = {};
      for (const p of [1, 2, 3, 4, 5]) out.phase[p] = await phase(p);
      await new Promise((r) => setTimeout(r, 1400));
      out.phaseWarm = {};
      for (const p of [4, 3, 2, 1, 5]) out.phaseWarm[p] = await phase(p);
      // pick a visible polyline and toggle selection
      const feat = document.querySelector('#svg-main .layer-traffic polyline.feat-shape[data-feature-id]');
      const id = feat && feat.dataset.featureId;
      out.featId = id;
      const hit = () => document.querySelector('#svg-main [data-feature-id="' + id + '"]');
      out.select = await time(() => ${PICK}(hit()));
      out.diag = {
        svgClass: document.getElementById('svg-main').getAttribute('class'),
        selected: document.querySelectorAll('#svg-main .feat-shape.is-selected').length,
        dimmed: (() => {
          const el = [...document.querySelectorAll('#svg-main .feat-shape')].find(e => !e.classList.contains('is-selected'));
          return el ? getComputedStyle(el).opacity : null;
        })(),
        firstClass: document.querySelector('#svg-main .feat-shape')?.getAttribute('class'),
      };
      out.deselect = await time(() => ${PICK}(hit()));
      out.clear = await time(() => document.getElementById('btn-clear-sel').click());
      // wheel zoom out in 12 steps, then back in; report per-step sync and paint
      const vp = document.getElementById('viewport');
      out.zoomOut = [];
      for (let i = 0; i < 12; i++) {
        out.zoomOut.push(await time(() => vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, clientX: 700, clientY: 450, bubbles: true, cancelable: true }))));
      }
      out.zoomIn = [];
      for (let i = 0; i < 12; i++) {
        out.zoomIn.push(await time(() => vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 700, clientY: 450, bubbles: true, cancelable: true }))));
      }
      // Panning is transform-only: each move must stay far below a frame.
      out.pan = [];
      for (let round = 0; round < 3; round++) {
        vp.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 700, clientY: 450 }));
        for (let k = 0; k < 6; k++) {
          out.pan.push(await time(() => window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 700 + k * 10, clientY: 450 + k * 4 }))));
        }
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
        await frame();
      }
      out.longTasks = (window.__perf?.longTasks || []).map(x => x.dur);
      return out;
    })()`);
    result.traffic = traffic;
    for (const [p, v] of Object.entries(traffic.phase)) {
      metric(result, "city-traffic-phase-" + p, v.sync);
      metric(result, "city-traffic-phase-paint-" + p, v.paint);
    }
    for (const [p, v] of Object.entries(traffic.phaseWarm || {})) {
      metric(result, "city-traffic-phasewarm-" + p, v.sync);
    }
    metric(result, "city-traffic-select", traffic.select.sync);
    metric(result, "city-traffic-select-paint", traffic.select.paint);
    metric(result, "city-traffic-deselect", traffic.deselect.sync);
    metric(result, "city-traffic-clear", traffic.clear.sync);
    metric(result, "city-traffic-zoom-out-max", Math.max(...traffic.zoomOut.map((x) => x.sync)));
    metric(result, "city-traffic-zoom-in-max", Math.max(...traffic.zoomIn.map((x) => x.sync)));
    metric(result, "city-traffic-pan-move-max", Math.max(...traffic.pan.map((x) => x.sync)));

    // Zoning mode interactions.
    result.page = "city-zoning";
    await cdp.send("Page.navigate", { url: cityUrl("/city.html?mode=zoning&phase=5") });
    await cdp.waitFor("window.__cityPickables && window.__cityPickables().blocks.length > 10");
    const zoning = await cdp.eval(`(async () => {
      const frame = ${FRAME};
      const out = {};
      const time = async (fn) => {
        const t0 = performance.now();
        fn();
        const sync = performance.now() - t0;
        await frame();
        return { sync, paint: performance.now() - t0 };
      };
      const phase = async (p) => {
        const btn = document.querySelector('#phase-group button[data-phase="' + p + '"]');
        const t0 = performance.now();
        btn.click();
        const sync = performance.now() - t0;
        await frame();
        return { sync, paint: performance.now() - t0 };
      };
      out.phase = {};
      for (const p of [1, 2, 3, 4, 5]) out.phase[p] = await phase(p);
      await new Promise((r) => setTimeout(r, 1400));
      out.phaseWarm = {};
      for (const p of [4, 3, 2, 1, 5]) out.phaseWarm[p] = await phase(p);
      const block = document.querySelector('#svg-main polygon[data-zone-id]');
      const id = block && block.dataset.zoneId;
      out.blockId = id;
      const hit = () => document.querySelector('#svg-main [data-zone-id="' + id + '"]');
      out.select = await time(() => ${PICK}(hit()));
      out.deselect = await time(() => ${PICK}(hit()));
      out.clear = await time(() => document.getElementById('btn-clear-sel').click());
      const vp = document.getElementById('viewport');
      out.zoomOut = [];
      for (let i = 0; i < 12; i++) {
        out.zoomOut.push(await time(() => vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, clientX: 700, clientY: 450, bubbles: true, cancelable: true }))));
      }
      out.zoomIn = [];
      for (let i = 0; i < 12; i++) {
        out.zoomIn.push(await time(() => vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 700, clientY: 450, bubbles: true, cancelable: true }))));
      }
      out.longTasks = (window.__perf?.longTasks || []).map(x => x.dur);
      out.svgNodes = document.querySelectorAll('#svg-main *').length;
      return out;
    })()`);
    result.zoning = zoning;
    for (const [p, v] of Object.entries(zoning.phase)) {
      metric(result, "city-zoning-phase-" + p, v.sync);
      metric(result, "city-zoning-phase-paint-" + p, v.paint);
    }
    for (const [p, v] of Object.entries(zoning.phaseWarm || {})) {
      metric(result, "city-zoning-phasewarm-" + p, v.sync);
    }
    metric(result, "city-zoning-select", zoning.select.sync);
    metric(result, "city-zoning-select-paint", zoning.select.paint);
    metric(result, "city-zoning-deselect", zoning.deselect.sync);
    metric(result, "city-zoning-clear", zoning.clear.sync);
    metric(result, "city-zoning-zoom-out-max", Math.max(...zoning.zoomOut.map((x) => x.sync)));
    metric(result, "city-zoning-zoom-in-max", Math.max(...zoning.zoomIn.map((x) => x.sync)));

    // Integrated mode: the heaviest scene (blocks + network + sites + one label pass).
    result.page = "city-integrated";
    await cdp.send("Page.navigate", { url: cityUrl("/city.html?mode=integrated&phase=5") });
    await cdp.waitFor("window.__cityPickables && window.__cityPickables().blocks.length > 10");
    const integrated = await cdp.eval(`(async () => {
      const frame = ${FRAME};
      const out = {};
      const time = async (fn) => {
        const t0 = performance.now();
        fn();
        const sync = performance.now() - t0;
        await frame();
        return { sync, paint: performance.now() - t0 };
      };
      const phase = async (p) => {
        const btn = document.querySelector('#phase-group button[data-phase="' + p + '"]');
        const t0 = performance.now();
        btn.click();
        const sync = performance.now() - t0;
        await frame();
        return { sync, paint: performance.now() - t0 };
      };
      out.phase = {};
      for (const p of [1, 2, 3, 4, 5]) out.phase[p] = await phase(p);
      // 第二轮（warm）：给用户等价的操作间隔，让空闲预热建好相邻阶段位图。
      // canvas 渲染器的切换成本在命中后才有意义（guide §6 Stage 2/3 口径）。
      await new Promise((r) => setTimeout(r, 1400));
      out.phaseWarm = {};
      for (const p of [4, 3, 2, 1, 5]) out.phaseWarm[p] = await phase(p);
      const pin = document.querySelector('#svg-main .fac-pin');
      const pinId = pin && pin.dataset.siteId;
      const hit = () => document.querySelector('#svg-main .fac-pin[data-site-id="' + pinId + '"]');
      out.select = await time(() => ${PICK}(hit()));
      out.select2 = await time(() => ${PICK}(hit()));
      out.clear = await time(() => document.getElementById('btn-clear-sel').click());
      out.modeSwitch = await time(() => document.querySelector('#mode-group button[data-mode="traffic"]').click());
      out.modeBack = await time(() => document.querySelector('#mode-group button[data-mode="integrated"]').click());
      // Opacity slider must repaint layer opacity, not rebuild the scene.
      const op = document.getElementById('op-slider');
      out.opacityDrag = [];
      for (let i = 0; i < 10; i++) {
        op.value = String(54 + i * 3);
        out.opacityDrag.push(await time(() => op.dispatchEvent(new Event('input'))));
      }
      out.compareOn = await time(() => {
        const compare = document.getElementById('chk-compare');
        compare.checked = true;
        compare.dispatchEvent(new Event('change'));
      });
      // Dragging the split must only move clip rects, not rebuild both scenes.
      out.splitDrag = [];
      const splitSlider = document.getElementById('split-slider');
      for (let i = 0; i < 10; i++) {
        splitSlider.value = String(620 + i * 24);
        out.splitDrag.push(await time(() => splitSlider.dispatchEvent(new Event('input'))));
      }
      out.compareOff = await time(() => {
        const compare = document.getElementById('chk-compare');
        compare.checked = false;
        compare.dispatchEvent(new Event('change'));
      });
      out.longTasks = (window.__perf?.longTasks || []).map(x => x.dur);
      out.svgNodes = document.querySelectorAll('#svg-main *').length;
      out.canvasStats = window.__cityCanvasStats ? window.__cityCanvasStats() : null;
      return out;
    })()`);
    result.integrated = integrated;
    for (const [p, v] of Object.entries(integrated.phase)) {
      metric(result, "city-integrated-phase-" + p, v.sync);
      metric(result, "city-integrated-phase-paint-" + p, v.paint);
    }
    for (const [p, v] of Object.entries(integrated.phaseWarm || {})) {
      metric(result, "city-integrated-phasewarm-" + p, v.sync);
    }
    metric(result, "city-integrated-select", integrated.select.sync);
    metric(result, "city-integrated-clear", integrated.clear.sync);
    metric(result, "city-integrated-mode-switch", integrated.modeSwitch.sync);
    metric(result, "city-integrated-mode-back", integrated.modeBack.sync);
    metric(result, "city-integrated-compare-on", integrated.compareOn.sync);
    metric(result, "city-integrated-compare-off", integrated.compareOff.sync);
    metric(result, "city-integrated-opacity-drag-max", Math.max(...integrated.opacityDrag.map((x) => x.sync)));
    metric(result, "city-integrated-split-drag-max", Math.max(...integrated.splitDrag.map((x) => x.sync)));
    if (integrated.canvasStats) {
      metric(result, "city-canvas-cache-hits", integrated.canvasStats.hits, "count");
      metric(result, "city-canvas-cache-misses", integrated.canvasStats.misses, "count");
      metric(result, "city-canvas-cache-entries", integrated.canvasStats.entries, "count");
    }

    // Index phase switches.
    result.page = "index";
    await cdp.send("Page.navigate", { url: BASE + "/" });
    await cdp.waitFor("document.querySelectorAll('#svg-main path[data-feature-id]').length >= 9");
    const index = await cdp.eval(`(async () => {
      const frame = ${FRAME};
      const out = {};
      const time = async (fn) => {
        const t0 = performance.now();
        fn();
        const sync = performance.now() - t0;
        await frame();
        return { sync, paint: performance.now() - t0 };
      };
      out.phase = {};
      for (const p of [1, 2, 3, 4, 5, 0]) {
        const btn = p === 0 ? document.getElementById('btn-all-phases') : document.querySelector('#phase-group button[data-phase="' + p + '"]');
        out.phase[p] = await time(() => btn.click());
      }
      out.longTasks = (window.__perf?.longTasks || []).map(x => x.dur);
      return out;
    })()`);
    result.index = index;
    for (const [p, v] of Object.entries(index.phase)) metric(result, "index-phase-" + p, v.sync);

    result.linkNav = [];
    for (const [from, to, ready] of [
      ["/", "/city.html", "window.__cityPickables && window.__cityPickables().blocks.length > 10"],
      ["/city.html", "/index.html", "document.querySelectorAll('#svg-main path[data-feature-id]').length >= 9"],
    ]) {
      await cdp.send("Page.navigate", { url: from === "/city.html" ? cityUrl(from) : BASE + from });
      await cdp.waitFor("document.readyState === 'complete'");
      await sleep(1800);
      const start = Date.now();
      await cdp.eval(`document.querySelector('.main-nav a[href="./${to.replace(/^\//, "")}"]')?.click()`);
      await cdp.waitFor(ready);
      const elapsed = Date.now() - start;
      const activation = await cdp.eval("performance.getEntriesByType('navigation')[0]?.activationStart || 0");
      result.linkNav.push({ from, to, ms: elapsed, activationStart: Math.round(activation) });
    }

    result.consoleErrors = cdp.errors;
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, JSON.stringify(result, null, 2));
    console.log(JSON.stringify({
      label,
      navigations: result.navigations.map((n) => ({
        page: n.name, readyMs: Math.round(n.readyMs), fcp: Math.round(n.fcp),
        dcl: Math.round(n.dcl), ttfb: Math.round(n.ttfb), svgNodes: n.svgNodes,
        longTasks: n.longTasks.map((x) => Math.round(x)),
      })),
      keyMetrics: result.metrics.filter((m) => !m.key.includes("paint")),
      linkNav: result.linkNav,
      consoleErrors: result.consoleErrors,
      out: outFile,
    }, null, 2));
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
