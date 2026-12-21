#!/usr/bin/env node
/*
 * Local smoke test for the map workbench.
 * Starts the static server, drives headless Edge/Chrome through CDP, checks the
 * two pages (发展阶段 + 城市建设) render, that the three city modes and the
 * legacy 302 links work, and that a few core interactions do not throw.
 *
 * Usage: npm run smoke
 * Set CHROME_PATH to override the browser executable.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { pickPort } from "./net_port.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const APP_PORT = 5760;
/** 首选调试端口；真正用哪个由 pickPort() 现挑（Windows 保留端口段会让写死的端口 bind 失败）。 */
const CDP_PORT_HINT = Number(process.env.CDP_PORT || 9333);
const BASE = `http://127.0.0.1:${APP_PORT}`;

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

/**
 * 交互冒烟用的手势工具：把地图坐标算成 client 坐标，再派发真实的 pointer 事件。
 * 相机状态从 #stage 的 transform 读，不依赖页面暴露测试钩子。
 */
const PICK_HELPERS = `
window.__cam = () => {
  const stage = document.getElementById('stage');
  let m = { a: 1, e: 0, f: 0 };
  try { m = new DOMMatrix(getComputedStyle(stage).transform); } catch (error) { /* identity */ }
  return { zoom: m.a || 1, panX: m.e || 0, panY: m.f || 0, rect: document.getElementById('viewport').getBoundingClientRect() };
};
window.__clientOf = (mx, my) => {
  const c = window.__cam();
  return { x: c.rect.left + c.panX + mx * c.zoom, y: c.rect.top + c.panY + my * c.zoom };
};
window.__ptr = (type, x, y, buttons, target) => {
  (target || document.getElementById('viewport')).dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
    button: 0, buttons, clientX: x, clientY: y,
  }));
};
window.__clickMap = (mx, my) => {
  const p = window.__clientOf(mx, my);
  window.__ptr('pointerdown', p.x, p.y, 1);
  window.__ptr('pointerup', p.x, p.y, 0);
  return p;
};
window.__dragMap = (mx, my, dx, dy) => {
  const p = window.__clientOf(mx, my);
  const before = document.getElementById('stage').style.transform;
  window.__ptr('pointerdown', p.x, p.y, 1);
  window.__ptr('pointermove', p.x + dx, p.y + dy, 1, window);
  window.__ptr('pointerup', p.x + dx, p.y + dy, 0, window);
  return { moved: before !== document.getElementById('stage').style.transform, before };
};
window.__lines = () => {
  if (window.__cityDrawn) return window.__cityDrawn().map((l) => ({ id: l.id, sub: l.sub, pts: l.pts, stroke: l.stroke }));
  return [...document.querySelectorAll('#svg-main .layer-traffic polyline[data-feature-id]')].map((el) => ({
    id: el.dataset.featureId,
    sub: el.dataset.subType,
    pts: el.getAttribute('points').trim().split(' ').filter(Boolean).map((s) => s.split(',').map(Number)),
    stroke: el.getAttribute('stroke'),
  }));
};
window.__blockIds = () => (window.__cityPickables ? window.__cityPickables().blocks.map((b) => b.id)
  : [...document.querySelectorAll('#svg-main polygon[data-zone-id]')].map((el) => el.dataset.zoneId));
window.__blockCount = () => window.__blockIds().length;
window.__segDist = (x, y, pts) => {
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = pts[i][0], ay = pts[i][1], bx = pts[i + 1][0], by = pts[i + 1][1];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let t = len2 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = ax + t * dx - x, qy = ay + t * dy - y;
    best = Math.min(best, qx * qx + qy * qy);
  }
  return Math.sqrt(best);
};
window.__midOf = (line) => line.pts[Math.floor(line.pts.length / 2)];
window.__isolated = (subs, clearPx) => {
  const lines = window.__lines();
  const thin = lines.filter((l) => subs.includes(l.sub));
  // 实建观测道路也是单视图的拾取候选（obs-road）：隔离样本也要离它们足够远，
  // 否则同址选单会按设计弹出，而断言要求的是"单候选直接选中"。
  const observed = (window.__cityPickables && window.__cityPickables().observed) || [];
  for (const t of thin) {
    const m = window.__midOf(t);
    let ok = true;
    for (const other of lines) {
      if (other === t) continue;
      if (window.__segDist(m[0], m[1], other.pts) < clearPx) { ok = false; break; }
    }
    if (ok) for (const o of observed) {
      if (window.__segDist(m[0], m[1], o.coords) < clearPx) { ok = false; break; }
    }
    if (ok) return t;
  }
  return null;
};
window.__overlap = (subA, subB, maxPx) => {
  const lines = window.__lines();
  const a = lines.filter((l) => l.sub === subA);
  const b = lines.filter((l) => l.sub === subB);
  for (const la of a) {
    for (const point of la.pts) {
      for (const lb of b) {
        if (lb === la) continue;
        if (window.__segDist(point[0], point[1], lb.pts) <= maxPx) return { a: la, b: lb, at: point };
      }
    }
  }
  return null;
};
window.__pins = () => [...document.querySelectorAll('#svg-main .fac-pin, #svg-main .metro-station')].map((el) => {
  const box = el.getBBox();
  return [box.x + box.width / 2, box.y + box.height / 2];
});
window.__bestOverlap = (subA, subB, maxPx) => {
  const lines = window.__lines();
  const pins = window.__pins();
  const a = lines.filter((l) => l.sub === subA);
  const b = lines.filter((l) => l.sub === subB);
  let best = null;
  for (const la of a) {
    for (const point of la.pts) {
      for (const lb of b) {
        if (lb === la) continue;
        if (window.__segDist(point[0], point[1], lb.pts) > maxPx) continue;
        let clear = Infinity;
        for (const other of lines) {
          if (other === la || other === lb) continue;
          const d = window.__segDist(point[0], point[1], other.pts);
          if (d < clear) clear = d;
        }
        for (const center of pins) {
          const d = Math.hypot(center[0] - point[0], center[1] - point[1]);
          if (d < clear) clear = d;
        }
        if (!best || clear > best.clear) best = { at: point, a: la.id, b: lb.id, clear };
      }
    }
  }
  return best;
};
window.__focusMap = (mx, my, targetZoom) => {
  const vp = document.getElementById('viewport');
  const rect = vp.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  for (let i = 0; i < 40 && window.__cam().zoom < targetZoom - 0.02; i++) {
    vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
  }
  for (let i = 0; i < 40 && window.__cam().zoom > targetZoom + 0.02; i++) {
    vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
  }
  const have = window.__clientOf(mx, my);
  window.__dragMap(mx, my, cx - have.x, cy - have.y);
  return { zoom: window.__cam().zoom };
};
window.__clearSel = () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
};
window.__sel = () => new URL(location.href).searchParams.get('sel');
window.__renderer = () => (window.__cityRenderer ? window.__cityRenderer() : 'svg');
window.__drawn = () => window.__cityDrawn();
window.__blocks = () => window.__cityPickables().blocks;
window.__blockCount = () => window.__blocks().length;
window.__drawnStrokes = () => {
  if (window.__cityRenderer && window.__cityRenderer() === 'canvas') {
    return window.__cityDrawn().filter((l) => l.stroke).map((l) => ({
      id: l.id, sub: l.sub, stroke: l.stroke, metroLine: l.sub === 'transit_metro' ? (l.metro || 'INFRA') : '',
    }));
  }
  return [...document.querySelectorAll('#svg-main .layer-traffic polyline[data-sub-type]')]
    .filter((el) => el.getAttribute('stroke'))
    .map((el) => ({ id: el.dataset.featureId, sub: el.dataset.subType, stroke: el.getAttribute('stroke'), metroLine: el.dataset.metroLine }));
};
window.__subCount = (prefix) => {
  if (window.__cityRenderer && window.__cityRenderer() === 'canvas') return window.__cityDrawn().filter((l) => (l.sub || '').startsWith(prefix)).length;
  return document.querySelectorAll('#svg-main .layer-traffic polyline[data-sub-type^="' + prefix + '"]').length;
};
window.__gwyCount = () => {
  if (window.__cityRenderer && window.__cityRenderer() === 'canvas') return window.__cityDrawn().filter((l) => (l.id || '').startsWith('GWY_')).length;
  return document.querySelectorAll('#svg-main polyline[data-feature-id^="GWY_"]').length;
};
window.__inPoly = (x, y, pts) => {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
window.__blockInside = () => {
  const blocks = window.__blocks();
  for (const b of blocks) {
    const bb = b.bbox;
    const c = [(bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2];
    if (window.__inPoly(c[0], c[1], b.coords)) return { id: b.id, at: c };
    for (const p of b.coords) {
      const q = [p[0] * 0.5 + c[0] * 0.5, p[1] * 0.5 + c[1] * 0.5];
      if (window.__inPoly(q[0], q[1], b.coords)) return { id: b.id, at: q };
    }
  }
  return null;
};
`;


function readZoning() {
  const root = join(process.cwd(), "content");
  const zoning = JSON.parse(readFileSync(join(root, "zoning.json"), "utf8"));
  for (const collection of ["blocks", "facilities"]) {
    const shard = join(root, `zoning.${collection}.json`);
    if (existsSync(shard)) zoning[collection] = JSON.parse(readFileSync(shard, "utf8"));
  }
  return zoning;
}

async function waitForFile(dir, prefix, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const found = readdirSync(dir).find((name) => name.startsWith(prefix) && !name.endsWith(".crdownload"));
    if (found) return join(dir, found);
    await sleep(150);
  }
  throw new Error("timeout waiting for download " + prefix);
}

async function waitForHttp(url, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(200);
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
        this.errors.push(
          "exception: " + (d.exception?.description || d.text || "unknown") +
          (d.url ? ` @ ${d.url}:${d.lineNumber ?? "?"}` : "")
        );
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

  async waitFor(expression, timeoutMs = 10000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        if (await this.eval(expression)) return;
      } catch {
        /* page not ready */
      }
      await sleep(200);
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

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log("[SKIP] no Edge/Chrome found; set CHROME_PATH to run smoke test");
    return;
  }

  const server = spawn(process.execPath, [join(process.cwd(), "tools", "serve.mjs"), `--port=${APP_PORT}`], {
    stdio: "ignore",
  });
  // 调试端口现挑：Windows 的保留端口段（Hyper-V/WSL）会让写死的端口 bind 失败，
  // 表现是浏览器起来了却没有 DevTools 端口、页面永远不 ready。先挑一个能 bind 的。
  const CDP_PORT = await pickPort(CDP_PORT_HINT);
  if (CDP_PORT !== CDP_PORT_HINT) console.log(`[INFO] CDP :${CDP_PORT_HINT} 不可用，改用 :${CDP_PORT}`);
  const profile = join(tmpdir(), "xuantong-smoke-" + Date.now());
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      ...(process.env.CI ? ["--no-sandbox"] : []),
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  let cdp;
  let failed = false;
  try {
    await waitForHttp(BASE + "/");
    await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);
    cdp = await openCdp(CDP_PORT);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    // 页面级注入拾取/计数 helpers：ready 与所有断言统一用（渲染器无关）。
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: PICK_HELPERS }).catch(() => {});
    const downloadDir = join(tmpdir(), "xuantong-smoke-downloads-" + Date.now());
    mkdirSync(downloadDir, { recursive: true });
    try {
      await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir });
    } catch (error) {
      console.warn("[WARN] download behavior unavailable: " + error.message);
    }

    // SMOKE_QUERY=renderer=canvas 让整套冒烟跑在 canvas 渲染器上（Stage 3+ 默认切换前后的回归）。
    const SMOKE_QUERY = process.env.SMOKE_QUERY || "";
    const cityUrl = (p) => p + (SMOKE_QUERY ? (p.includes("?") ? "&" : "?") + SMOKE_QUERY : "");

    const manifest = JSON.parse(readFileSync(join(process.cwd(), "manifest.json"), "utf8"));
    const expectedTrafficCount = String(manifest.counts?.trafficFeatures ?? 470);
    const expectedFacilityCount = String(manifest.counts?.zoningFacilities ?? 145);
    const zoning = readZoning();
    const trafficData = JSON.parse(readFileSync(join(process.cwd(), "content", "traffic.json"), "utf8"));
    // Carto unity (docs/CARTO_UNITY.md): built plan roads are drawn once by the
    // observation layer, partial roads contribute residual pieces instead.
    const cartoLinksPath = join(process.cwd(), "data", "carto-links.json");
    const cartoLinks = existsSync(cartoLinksPath) ? JSON.parse(readFileSync(cartoLinksPath, "utf8")) : null;
    const cartoPlanRoadLinks = cartoLinks?.roads?.plan ?? {};
    const cartoBuiltPlanCount = Object.values(cartoPlanRoadLinks).filter((l) => l.state === "built").length;
    const cartoResidualPieces = Object.values(cartoPlanRoadLinks).reduce((n, l) => n + (l.state === "partial" ? (l.residual?.length || 0) : 0), 0);
    const cartoBuiltPlanIds = Object.entries(cartoPlanRoadLinks).filter(([, l]) => l.state === "built").map(([id]) => id);
    const cartoSnapshotRoadCount = JSON.parse(readFileSync(join(process.cwd(), "data", "carto-current.json"), "utf8")).roads.features.length;
    const zonePalette = JSON.parse(readFileSync(join(process.cwd(), "src", "shared", "zone-palette.json"), "utf8")).zones;
    const trafficPaletteFile = JSON.parse(readFileSync(join(process.cwd(), "src", "shared", "traffic-palette.json"), "utf8"));
    const trafficPalette = trafficPaletteFile.subtypes;
    const metroLinePalette = trafficPaletteFile.metroLines;
    const freightFacility = zoning.facilities.find((facility) => facility.id === "FAC_S9_FREIGHT");
    const freightRoad = freightFacility && trafficData.features.find((feature) => feature.id === freightFacility.accessRef);
    const shoreSample = (trafficData.shorelines || []).find((shore) => shore.id === "SH_S2_CBD_QUAY");
    const shoreRoad = shoreSample && trafficData.features.find((feature) => feature.id === shoreSample.linkedRoadId);
    // Metro stations: 22 unique coords, 17 hang on a facility (drawn as a site
    // roundel), 5 are standalone (drawn by metro-stations.ts).
    const metroStationMap = new Map();
    for (const feature of trafficData.features) {
      if (feature.subType !== "transit_metro" || feature.type !== "polyline" || feature.isLead || feature.depot) continue;
      for (const station of feature.stations || []) {
        if (!Array.isArray(station.at)) continue;
        const key = Math.round(station.at[0]) + "|" + Math.round(station.at[1]);
        const rec = metroStationMap.get(key) || { refs: new Set() };
        if (station.ref) rec.refs.add(station.ref);
        metroStationMap.set(key, rec);
      }
    }
    const expectedMetroStations = metroStationMap.size;
    const expectedMetroFacilityStations = [...metroStationMap.values()].filter((rec) =>
      [...rec.refs].some((ref) => zoning.facilities.some((facility) => facility.id === ref))
    ).length;
    const expectedStandaloneStations = expectedMetroStations - expectedMetroFacilityStations;

    const activeBlocks = (phase) =>
      zoning.blocks.filter((block) => block.phase <= phase && phase < (block.retirePhase ?? 6)).length;
    const activeFacilities = (phase) =>
      zoning.facilities.filter((facility) => facility.phase <= phase && phase < (facility.retirePhase ?? 6)).length;

    const selectPhase = (phase, blockCount) => `(() => {
      const button = document.querySelector('#phase-group button[data-phase="${phase}"]');
      if (!button || button.disabled) return true;
      button.click();
      return document.getElementById('phase-hud').textContent.includes('P${phase} ') &&
        window.__blockCount() === ${blockCount};
    })()`;

    const layoutCheck = `(async () => {
      const app = document.querySelector('.app');
      const viewport = document.getElementById('viewport');
      const left = document.getElementById('btn-toggle-left');
      const right = document.getElementById('btn-toggle-right');
      const only = document.getElementById('btn-map-only');
      if (!app || !viewport || !left || !right || !only) return false;
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const base = viewport.clientWidth;
      const zoomBefore = document.getElementById('zoom-readout').textContent;
      left.click(); await frame();
      const afterLeft = viewport.clientWidth;
      left.click(); await frame();
      only.click(); await frame();
      const afterOnly = viewport.clientWidth;
      const mapOnly = app.classList.contains('map-only');
      only.click(); await frame();
      const restored = !app.classList.contains('map-only') &&
        !app.classList.contains('rail-left-collapsed') &&
        !app.classList.contains('rail-right-collapsed');
      const zoomKept = document.getElementById('zoom-readout').textContent === zoomBefore;
      if (!(afterLeft > base && afterOnly > base && mapOnly && restored && zoomKept)) {
        throw new Error(JSON.stringify({ base, afterLeft, afterOnly, mapOnly, restored, classes: app.className }));
      }
      return true;
    })()`;

    const pages = [
      {
        name: "index",
        url: BASE + "/",
        ready: "document.querySelectorAll('#svg-main path[data-feature-id]').length >= 9",
        checks: [
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["phase tips", "document.getElementById('phase-tips').innerText.length > 0"],
          ["phase axis", "document.querySelectorAll('#phase-group button[data-phase]').length === 5"],
          ["no contract warnings", "!document.getElementById('contract-warning')"],
          ["two-page navigation", "(document.querySelectorAll('.main-nav a').length === 2 && !!document.querySelector('.main-nav a[href=\"./city.html\"]'))"],
          ["district coverage and detached land", `(() => {
            const covers = (id, x, y) => document.querySelector(
              '#svg-main path[data-feature-id="' + id + '"]'
            )?.isPointInFill(new DOMPoint(x, y));
            return covers('S7', 550, 200) && covers('S6', 976, 722) &&
              covers('S4', 820, 1460) && !covers('S7', 750, 600);
          })()`],
          ["export menu opens", `(() => {
            const details = document.querySelector('.export-menu');
            const summary = details?.querySelector('summary');
            const body = details?.querySelector('.export-menu-body');
            if (!details || !summary || !body) return false;
            summary.click();
            const open = details.open && getComputedStyle(body).display !== 'none';
            details.open = false;
            return open;
          })()`],
          ["boot veil is dismissed after the first render", `(async () => {
            await new Promise((r) => setTimeout(r, 260));
            const app = document.querySelector('.app');
            const veil = document.getElementById('map-veil');
            const stage = document.getElementById('stage');
            return !!veil && app.classList.contains('is-ready') &&
              getComputedStyle(veil).visibility === 'hidden' &&
              Number(getComputedStyle(stage).opacity) > 0.95;
          })()`],
          ["layout collapse / map-only", layoutCheck],
          ["P1 phase switch", "(document.querySelector('#phase-group button[data-phase=\\\"1\\\"]')?.click(), true)"],
          ["P1 title", "document.getElementById('phase-title').innerText.includes('P1')"],
          ["P1 district visibility", "!!document.querySelector('path[data-feature-id=S1]') && !document.querySelector('path[data-feature-id=S7]')"],
          [
            "wheel zoom",
            "(()=>{const v=document.getElementById('viewport');const b=document.getElementById('zoom-readout').textContent;v.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,clientX:700,clientY:500,bubbles:true,cancelable:true}));return document.getElementById('zoom-readout').textContent!==b;})()",
          ],
        ],
      },
      {
        name: "city-built",
        url: cityUrl(BASE + "/city.html"),
        ready: "!!document.querySelector('#built-map path')",
        checks: [
          ["Carto only, no draft or plan", `(async () => {
            const s = await (await fetch('/api/as-built')).json();
            const n = document.querySelectorAll('#built-map [data-observation]').length;
            return document.querySelector('#built-info').getBoundingClientRect().height > 0 && n === s.roads.features.length + s.buildings.length + s.sites.length &&
              !!document.querySelector('#built-tab.active') && !document.querySelector('#phase-group [data-phase].active') &&
              getComputedStyle(document.querySelector('#scene-canvas')).display === 'none';
          })()`],
          ["observed zoning and roads", `(() => {
            document.querySelector('#mode-group [data-mode="zoning"]').click();
            const grid = document.querySelector('#count-readout').textContent.includes('格已划用地');
            document.querySelector('#mode-group [data-mode="traffic"]').click();
            const roads = document.querySelectorAll('#built-map path').length;
            document.querySelector('#mode-group [data-mode="integrated"]').click();
            return grid && roads > 0 && document.querySelectorAll('#built-map path').length > roads;
          })()`],
          ["planned phase and return", `(() => {
            document.querySelector('#phase-group [data-phase="2"]').click();
            if (document.querySelector('#built-map') || !location.search.includes('phase=2')) return false;
            document.querySelector('#built-tab').click();
            return !!document.querySelector('#built-map path') && !location.search.includes('phase=');
          })()`],
        ],
      },
      {
        name: "city-default",
        url: cityUrl(BASE + "/city.html?phase=5"),
        ready: "document.querySelectorAll('#svg-main *').length > 100",
        checks: [
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["boot veil is dismissed after the first render", `(async () => {
            await new Promise((r) => setTimeout(r, 260));
            const app = document.querySelector('.app');
            const veil = document.getElementById('map-veil');
            const stage = document.getElementById('stage');
            return !!veil && app.classList.contains('is-ready') &&
              getComputedStyle(veil).visibility === 'hidden' &&
              Number(getComputedStyle(stage).opacity) > 0.95;
          })()`],
          ["defaults to 综合 mode", "document.querySelector('.app').dataset.mode === 'integrated'"],
          ["工程视图 selector is grouped into 全景 / 阶段 / 分区", `(() => {
            const groups = [...document.querySelectorAll('#view-select optgroup')];
            const labels = groups.map(g => g.label);
            const ids = [...document.querySelectorAll('#view-select option')].map(o => o.value);
            return groups.length === 3 && labels[0].includes('全景') && labels[1].includes('阶段') &&
              labels[2].includes('分区') && ids.length >= 15 &&
              ids.every(id => /^(all|p\\d|s[0-9a-z]+)$/.test(id));
          })()`],
          ["mode switch lives in the campaign row, not the command bar", `(() => {
            const inCampaign = !!document.querySelector('.campaign #mode-group');
            const inBar = !!document.querySelector('.commandbar #mode-group');
            const barFirst = document.querySelector('.commandbar').firstElementChild;
            return inCampaign && !inBar && barFirst?.classList.contains('view-picker') &&
              document.querySelectorAll('#mode-group button[data-mode]').length === 3;
          })()`],
          ["综合左栏只有 阶段对比 / 综合筛选 / 快速定位", `(() => {
            const rail = document.querySelector('.rail-left .rail-scroll');
            const cards = [...rail.children].filter(el => getComputedStyle(el).display !== 'none');
            const ids = cards.map(el => el.id || el.className);
            const title = (id) => (document.getElementById(id)?.querySelector('.card-title')?.textContent || '').trim();
            return title('card-compare').startsWith('阶段对比') &&
              title('card-filters').startsWith('综合筛选') &&
              title('card-search').startsWith('快速定位') &&
              [document.getElementById('traffic-editor'), document.getElementById('zoning-editor')]
                .every(el => getComputedStyle(el).display === 'none') &&
              ids.indexOf('card-compare') < ids.indexOf('card-filters') &&
              ids.indexOf('card-filters') < ids.indexOf('card-search');
          })()`],
          ["综合不显示编辑抽屉与图层外露卡", `(() => document.querySelectorAll('.rail-left .editor-card').length >= 2 &&
            [...document.querySelectorAll('.rail-left .editor-card')].every(el => getComputedStyle(el).display === 'none'))()`],
          ["five 综合筛选 presets", "document.querySelectorAll('#filter-chips button').length === 5 && document.querySelector('#filter-chips button.active')?.textContent === '全部'"],
          ["layer groups live in the 细调 drawer", "document.querySelectorAll('#card-filters [data-layer]').length >= 6 && !!document.getElementById('chk-layer-sites')"],
          ["split slider spans the card width", `(() => {
            const slider = document.getElementById('split-slider');
            const card = document.getElementById('card-compare');
            const sw = slider.getBoundingClientRect().width;
            const cw = card.getBoundingClientRect().width;
            return sw > cw - 6 && sw <= cw + 1;
          })()`],
          ["counts read out traffic / land use / sites", `document.getElementById('count-readout').textContent.includes('${activeBlocks(5)}') && document.getElementById('count-readout').textContent.includes('用地')`],
          ["no contract warnings", "!document.getElementById('contract-warning')"],
          ["guide copy", "document.getElementById('guide-body').innerText.length > 20"],
          ["phase axis", "document.querySelectorAll('#phase-group button[data-phase]').length === 5"],
          ["split compare renders two clipped scenes", `(() => {
            const compare = document.getElementById('chk-compare');
            compare.checked = true;
            compare.dispatchEvent(new Event('change'));
            return document.querySelectorAll('#svg-main .compare-scene').length === 2 &&
              document.querySelectorAll('#svg-main .compare-divider').length === 1;
          })()`],
          ["split compare defaults to P1 / P5 and is read-only", `(() => {
            const left = document.getElementById('cmp-left');
            const right = document.getElementById('cmp-right');
            const captions = [...document.querySelectorAll('.compare-label')].map(t => t.textContent);
            const scenes = [...document.querySelectorAll('#svg-main .compare-scene')];
            const counts = document.getElementById('count-readout').textContent;
            const blocks = window.__blockCount();
            return left.value === '1' && right.value === '5' &&
              captions.length === 2 && captions[0].startsWith('P1') && captions[1].startsWith('P5') &&
              scenes.every(g => getComputedStyle(g).pointerEvents === 'none') &&
              counts.includes('左 P1') && counts.includes('右 P5') && blocks > ${activeBlocks(1)};
          })()`],
          ["split compare accepts any two phases", `(() => {
            const left = document.getElementById('cmp-left');
            left.value = '3';
            left.dispatchEvent(new Event('change'));
            const captions = [...document.querySelectorAll('.compare-label')].map(t => t.textContent);
            const counts = document.getElementById('count-readout').textContent;
            return captions[0].startsWith('P3') && counts.includes('左 P3');
          })()`],
          ["turning compare off restores the single view", `(() => {
            const compare = document.getElementById('chk-compare');
            compare.checked = false;
            compare.dispatchEvent(new Event('change'));
            return document.querySelectorAll('#svg-main .compare-scene').length === 0 &&
              window.__blockCount() === ${activeBlocks(5)};
          })()`],
          ["clicking a phase exits compare", `(() => {
            const compare = document.getElementById('chk-compare');
            compare.checked = true;
            compare.dispatchEvent(new Event('change'));
            document.querySelector('#phase-group button[data-phase="2"]').click();
            return !document.getElementById('chk-compare').checked &&
              document.querySelectorAll('#svg-main .compare-scene').length === 0 &&
              document.getElementById('phase-hud').textContent.includes('P2 ');
          })()`],
          ["layout collapse / map-only", layoutCheck],
          [
            "wheel zoom",
            "(()=>{const v=document.getElementById('viewport');const b=document.getElementById('zoom-readout').textContent;v.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,clientX:700,clientY:500,bubbles:true,cancelable:true}));return document.getElementById('zoom-readout').textContent!==b;})()",
          ],
        ],
      },
      {
        name: "city-traffic",
        url: cityUrl(BASE + "/city.html?mode=traffic&phase=5"),
        ready: "window.__cityPickables ? window.__cityPickables().traffic.length > 10 : document.querySelectorAll('#svg-main .layer-traffic .feat-shape').length > 10",
        checks: [
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["mode is traffic", "document.querySelector('.app').dataset.mode === 'traffic'"],
          ["feature count（实建道路只由观测层计数）", `(() => {
            const text = document.getElementById('count-readout').textContent;
            const m = /交通 (\\d+) \\/ (\\d+) 条/.exec(text);
            const drawn = window.__cityDrawn();
            const obsRoads = document.querySelectorAll('#svg-main .layer-observed .obs-road').length;
            const builtIds = ["S1_ORG_L1","S1_ORG_L2","S1_ORG_L3","S1_ORG_L4","S1_ORG_L5","S1_ORG_L6","S1_ORG_L7","S1_ORG_R1","S1_ORG_R2","S1_ORG_R3","S1_ORG_R4","S1_ORG_R5","S1_ORG_R6","S1_ORG_L8","S1_ORG_L10","S1_ORG_L11","S1_ORG_L12","S1_ORG_R7","S1_ORG_L13","S1_ORG_R8","S1_ORG_L14","S1_ORG_L15","S1_ORG_R9","S1_ORG_R10","S1_ORG_L16","S1_BUILT_000","S1_BUILT_002","S1_BUILT_003","S1_BUILT_009","S1_BUILT_014","S1_BUILT_015","S1_BUILT_016","S1_BUILT_017","S1_BUILT_019","S1_BUILT_020","S1_BUILT_023","S1_BUILT_025","S1_BUILT_027","S1_BUILT_028","S1_BUILT_029","S1_BUILT_030","S1_BUILT_033","S1_BUILT_034","S1_BUILT_037","S1_BUILT_038","S1_BUILT_041","S1_BUILT_043","S1_BUILT_045","S1_BUILT_046","S1_BUILT_048","S1_BUILT_050","S1_BUILT_051","S1_BUILT_052","S1_BUILT_H01","S1_BUILT_H02","S1_BUILT_H03","S1_BUILT_H04","S1_BUILT_H05","S1_BUILT_H06","S1_BUILT_H07","S1_BUILT_H08","S1_BUILT_H09","S1_BUILT_H10","S1_BUILT_H11","AR_S1_RAD"];
            const leaked = builtIds.filter((id) => drawn.some((l) => l.id === id));
            return !!m && Number(m[2]) === ${expectedTrafficCount} && Number(m[1]) > 0 &&
              obsRoads === ${cartoSnapshotRoadCount} && leaked.length === 0;
          })()`],
          ["phase axis", "document.querySelectorAll('#phase-group button[data-phase]').length === 5"],
          ["工程视图 selector covers the unified list", "document.querySelectorAll('#view-select option').length >= 15"],
          ["交通左栏 = 阶段对比 + 交通编辑", `(() => {
            const rail = document.querySelector('.rail-left .rail-scroll');
            const cards = [...rail.children].filter(el => getComputedStyle(el).display !== 'none');
            const editor = document.getElementById('traffic-editor');
            return cards[1]?.id === 'card-compare' && cards[2]?.id === 'traffic-editor' && editor.open &&
              getComputedStyle(document.getElementById('zoning-editor')).display === 'none' &&
              getComputedStyle(document.getElementById('card-filters')).display === 'none' &&
              document.getElementById('card-search').closest('#traffic-editor') === editor;
          })()`],
          ["阶段对比在交通模式可用且分屏只画路网", `(() => {
            const compare = document.getElementById('chk-compare');
            compare.checked = true;
            compare.dispatchEvent(new Event('change'));
            const scenes = document.querySelectorAll('#svg-main .compare-scene').length;
            const blocks = window.__blockCount();
            compare.checked = false;
            compare.dispatchEvent(new Event('change'));
            return scenes === 2 && blocks === 0;
          })()`],
          ["two-page navigation", "document.querySelectorAll('.main-nav a').length === 2"],
          ["guide copy", "document.getElementById('guide-body').innerText.length > 20"],
          ["land-use cards hidden", `(() => {
            const cards = [...document.querySelectorAll('[data-modes]')];
            return cards.filter(el => (el.dataset.modes || '').split(' ').includes('zoning'))
              .every(el => getComputedStyle(el).display === 'none');
          })()`],
          ["no contract warnings", "!document.getElementById('contract-warning')"],
          ["P5 switch", "(document.querySelector('#phase-group button[data-phase=\\\"5\\\"]')?.click(), true)"],
          ["full mode", "(document.querySelector('#read-mode-group button[data-read=\"full\"]')?.click(), true)"],
          ["full polylines", "window.__drawn().length > 100 || document.querySelectorAll('#svg-main polyline').length > 100"],
          ["岸线默认不画（按需）", `(() => {
            window.__gwyBefore = window.__gwyCount();
            return document.querySelectorAll('#svg-main .shore-group').length === 0 &&
              !document.getElementById('count-readout').textContent.includes('岸线');
          })()`],
          ["「堤岸」按需叠加岸线，共线绿道让位", `(() => {
            document.getElementById('btn-shore').click();
            const shore = document.querySelectorAll('#svg-main .shore-group').length;
            const gwyAfter = window.__gwyCount();
            const note = document.getElementById('shore-legend-body').textContent;
            const hidden = Number((/已隐藏 (\\d+) 条/.exec(note) || [])[1] || 0);
            const legend = getComputedStyle(document.getElementById('hud-shore-legend')).display !== 'none';
            const counted = document.getElementById('count-readout').textContent.includes('岸线');
            const pressed = document.getElementById('btn-shore').getAttribute('aria-pressed') === 'true';
            return shore > 5 && hidden >= 1 && gwyAfter === window.__gwyBefore - hidden && legend && counted && pressed;
          })()`],
          ["岸线图例用下拉定位，不再平铺 78 段", `(() => {
            const legend = document.getElementById('hud-shore-legend');
            const map = document.getElementById('viewport').getBoundingClientRect();
            const box = legend.getBoundingClientRect();
            const sel = document.getElementById('shore-jump');
            if (!sel) return false;
            const options = sel.querySelectorAll('option').length;
            const groups = sel.querySelectorAll('optgroup').length;
            const target = [...sel.options].find(o => o.value);
            sel.value = target.value;
            sel.dispatchEvent(new Event('change'));
            const picked = document.getElementById('sf-name')?.value;
            const ok = options > 20 && groups >= 3 && box.height < map.height * 0.5 &&
              !document.querySelector('#shore-legend-body .shore-chip') && !!picked &&
              new URL(location.href).searchParams.get('kind') === 'shore';
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return ok;
          })()`],
          ["再次点「堤岸」收起岸线并恢复绿道", `(() => {
            document.getElementById('btn-shore').click();
            return document.querySelectorAll('#svg-main .shore-group').length === 0 &&
              window.__gwyCount() === window.__gwyBefore;
          })()`],
          ["All traffic presentation colors match", `(() => {
            const palette = ${JSON.stringify(trafficPalette)};
            const metro = ${JSON.stringify(metroLinePalette)};
            return window.__drawnStrokes()
              .every(line => {
                if (line.sub === 'transit_metro') {
                  return line.stroke === (metro[line.metroLine] || palette.transit_metro);
                }
                return line.stroke === palette[line.sub];
              });
          })()`],
          ["Metro lines use distinct colors", `(() => {
            const metro = ${JSON.stringify(metroLinePalette)};
            const colors = new Set(window.__drawnStrokes()
              .filter(l => l.sub === 'transit_metro' && Object.values(metro).includes(l.stroke) && l.stroke !== metro.INFRA)
              .map(l => l.stroke));
            const chips = document.querySelectorAll('#metro-line-chips .metro-line-chip');
            return colors.size === 4 && chips.length === 4;
          })()`],
          ["每个地铁站都是线路色圆环，不是公交小点", `(() => {
            const facilityStations = document.querySelectorAll('#svg-main .fac-pin[data-metro-lines]:not([data-metro-lines=""])').length;
            const standalone = document.querySelectorAll('#svg-main .metro-station').length;
            const rings = document.querySelectorAll('#svg-main .metro-ring').length;
            return facilityStations === ${expectedMetroFacilityStations} &&
              standalone === ${expectedStandaloneStations} &&
              facilityStations + standalone === ${expectedMetroStations} &&
              rings >= ${expectedMetroStations};
          })()`],
          ["河口新都合并为 M1/M4 换乘站", `(() => {
            const nodes = [...document.querySelectorAll('#svg-main .metro-station[data-station="河口新都"]')];
            return nodes.length === 1 && nodes[0].dataset.stationLines === 'M1,M4' &&
              nodes[0].querySelectorAll('.metro-ring').length === 2;
          })()`],
          ["公交细站默认关闭但地铁站常显", `(() => {
            return window.__cityStopDots() === 0 &&
              document.querySelectorAll('#svg-main .metro-ring').length >= ${expectedMetroStations};
          })()`],
          ["Metro selection keeps its line color", `(() => {
            const chip = document.querySelector('#metro-line-chips button[data-line="M1"]');
            if (!chip) return false;
            chip.click();
            const hit = window.__drawnStrokes().find((l) => l.id === 'TR_M1');
            return !!hit && hit.stroke === '#22c55e';
          })()`],
          ["从道路线上按下拖动可以平移，且不改选中", `(() => {
            ${PICK_HELPERS}
            const line = window.__lines().find((l) => l.sub === 'road_arterial');
            if (!line) return false;
            const m = window.__midOf(line);
            const before = window.__sel();
            const drag = window.__dragMap(m[0], m[1], 96, 44);
            const after = window.__sel();
            const menu = document.getElementById('pick-menu');
            const ok = drag.moved && after === before && (!menu || menu.hidden);
            window.__dragMap(m[0], m[1], -96, -44);
            return ok;
          })()`],
          ["骨架读法下底纹道路仍可点（看得见就点得到）", `(() => {
            ${PICK_HELPERS}
            document.querySelector('#read-mode-group button[data-read="skeleton"]').click();
            // 底纹线一律压到 0.16，全城 429 条都在画，靠"孤立中点"找位置不现实；
            // 改成逐条把视野推到 2.2× 再问拾取表：唯一候选的那条才算可测位置。
            const lines = window.__lines().filter((l) => l.sub === 'road_local');
            let spot = null;
            for (const line of lines) {
              const m = window.__midOf(line);
              window.__focusMap(m[0], m[1], 2.2);
              const hits = window.__cityPick(m[0], m[1]);
              if (hits.length === 1 && hits[0].id === line.id) { spot = { line, m }; break; }
            }
            if (!spot) return false;
            // 注意：全景按钮 btn-clear-sel 会连视野一起复位，这里只要清选中，用 Esc。
            window.__clearSel();
            window.__clickMap(spot.m[0], spot.m[1]);
            const menu = document.getElementById('pick-menu');
            if (menu && !menu.hidden) menu.querySelector('.pick-item').click();
            const sel = window.__sel();
            const sub = document.getElementById('f-sub').value;
            document.querySelector('#read-mode-group button[data-read="full"]').click();
            window.__clearSel();
            return sel === spot.line.id && sub === spot.line.sub;
          })()`],
          ["骨架读法下点骨架先命中骨架（底纹只让位、不吞点击）", `(() => {
            ${PICK_HELPERS}
            document.querySelector('#read-mode-group button[data-read="skeleton"]').click();
            const spot = window.__bestOverlap('road_local', 'road_arterial', 3);
            if (!spot) return false;
            window.__focusMap(spot.at[0], spot.at[1], Math.min(3.2, 8.6 / Math.max(spot.clear, 1.2)));
            window.__clearSel();
            window.__clickMap(spot.at[0], spot.at[1]);
            const menu = document.getElementById('pick-menu');
            const opened = !!menu && !menu.hidden;
            const ids = opened
              ? [...menu.querySelectorAll('.pick-item small')].map((s) => (s.textContent.split(' · ').pop() || ''))
              : [window.__sel()];
            const road = ids.indexOf(spot.b);
            const ctx = ids.indexOf(spot.a);
            document.querySelector('#read-mode-group button[data-read="full"]').click();
            window.__clearSel();
            // 断言的是"排序"而不是"只有两项"：主干道必须在候选里，且排在街坊路（底纹）之前；
            // 底纹被挤出候选表同样算让位。
            return road >= 0 && (ctx < 0 || road < ctx);
          })()`],
          ["骨架读法下 ④支道（次干道）是骨架正式成员，不是底纹", `(() => {
            ${PICK_HELPERS}
            document.querySelector('#read-mode-group button[data-read="skeleton"]').click();
            const pick = window.__cityPickables().traffic;
            const drawn = window.__cityDrawn();
            const collectors = drawn.filter((l) => l.sub === 'road_collector');
            const pickable = [...new Map(pick.filter((f) => f.subType === 'road_collector').map((f) => [f.id, f])).values()];
            const local = drawn.filter((l) => l.sub === 'road_local');
            const localPickable = [...new Map(pick.filter((f) => f.subType === 'road_local').map((f) => [f.id, f])).values()];
            document.querySelector('#read-mode-group button[data-read="full"]').click();
            window.__clearSel();
            // 支道全部登记、和全量同档（20 条以上，P4/P5 draw 得出来）；
            // 街坊路也登记，但那是"底纹可点"，两种口径都还在。
            return collectors.length > 20 && pickable.length === collectors.length &&
              local.length > 20 && localPickable.length === local.length;
          })()`],
          ["只留普通道路时，低倍下 0.7px 细线也能点中（8px 容差）", `(() => {
            ${PICK_HELPERS}
            document.querySelector('#read-mode-group button[data-read="full"]').click();
            const prefixes = ['road_', 'rail_', 'transit_', 'air_', 'water_'];
            const boxes = [...document.querySelectorAll('input[id^="chk_"]')].filter((el) =>
              prefixes.some((p) => el.id.slice(4).startsWith(p)));
            const saved = boxes.map((el) => ({ el, checked: el.checked }));
            const sites = document.getElementById('chk-layer-sites');
            const sitesSaved = sites && sites.checked;
            if (sites && sites.checked) { sites.checked = false; sites.dispatchEvent(new Event('change')); }
            saved.forEach((s) => {
              const keep = s.el.id === 'chk_road_local';
              if (s.el.checked !== keep) { s.el.checked = keep; s.el.dispatchEvent(new Event('change')); }
            });
            // 新街坊会接在旧路的中点。单线拾取用容差内没有邻线的样本，同址选单另测。
            const local = window.__isolated(['road_local'], 8.5 / window.__cam().zoom);
            let ok = false;
            if (local) {
              document.getElementById('btn-clear-sel').click();
              const m = window.__midOf(local);
              window.__focusMap(m[0], m[1], 2.2);
              window.__clickMap(m[0], m[1]);
              const menu = document.getElementById('pick-menu');
              ok = (!menu || menu.hidden) && window.__sel() === local.id &&
                document.getElementById('f-sub').value === 'road_local';
            }
            saved.forEach((s) => { if (s.el.checked !== s.checked) { s.el.checked = s.checked; s.el.dispatchEvent(new Event('change')); } });
            if (sites && sitesSaved) { sites.checked = true; sites.dispatchEvent(new Event('change')); }
            return ok;
          })()`],
          ["电车与主干道共走廊：同址选单里能改选主干道", `(() => {
            ${PICK_HELPERS}
            document.querySelector('#read-mode-group button[data-read="full"]').click();
            const spot = window.__bestOverlap('transit_tram', 'road_arterial', 3);
            if (!spot) return false;
            // 按"最近的邻居有多远"自适应放大：容差 8/zoom 必须小于这个距离，候选才只有电车 + 主干道。
            window.__focusMap(spot.at[0], spot.at[1], Math.min(3.2, 8.6 / Math.max(spot.clear, 1.2)));
            window.__clearSel();
            window.__clickMap(spot.at[0], spot.at[1]);
            const menu = document.getElementById('pick-menu');
            if (!menu || menu.hidden) return false;
            const items = [...menu.querySelectorAll('.pick-item')];
            const road = items.find((b) => b.querySelector('small').textContent.includes('主干道'));
            if (!road) return false;
            road.click();
            window.__pickedSpot = spot;
            return items.length === 2 && window.__sel() === spot.b &&
              document.getElementById('f-sub').value === 'road_arterial';
          })()`],
          ["关掉电车 / BRT 后，同一位置不再点到轨道", `(() => {
            ${PICK_HELPERS}
            const spot = window.__pickedSpot;
            if (!spot) return false;
            const ids = ['chk_transit_tram', 'chk_transit_brt'];
            const saved = ids.map((id) => { const el = document.getElementById(id); return { el, checked: el && el.checked }; });
            saved.forEach((s) => { if (s.el && s.el.checked) { s.el.checked = false; s.el.dispatchEvent(new Event('change')); } });
            window.__clearSel();
            window.__clickMap(spot.at[0], spot.at[1]);
            const menu = document.getElementById('pick-menu');
            const ok = (!menu || menu.hidden) && window.__sel() === spot.b &&
              document.getElementById('f-sub').value === 'road_arterial';
            saved.forEach((s) => { if (s.el && s.checked) { s.el.checked = true; s.el.dispatchEvent(new Event('change')); } });
            return ok;
          })()`],
          ["收起图层后提示「选中已隐藏」，并能一键恢复", `(() => {
            ${PICK_HELPERS}
            const selected = window.__sel();
            if (!selected) return false;
            const box = document.querySelector('[data-layer="road"]');
            box.checked = false;
            box.dispatchEvent(new Event('change'));
            const card = document.getElementById('pick-alts');
            const warned = !card.hidden && card.innerText.includes('已隐藏');
            const reveal = card.querySelector('[data-pick-reveal]');
            if (reveal) reveal.click();
            const restored = box.checked && window.__sel() === selected &&
              !document.getElementById('pick-alts').innerText.includes('已隐藏');
            return warned && !!reveal && restored;
          })()`],
          ["同址列表列出叠在同一位置的其它要素", `(() => {
            ${PICK_HELPERS}
            const card = document.getElementById('pick-alts');
            if (card.hidden) return false;
            const rows = [...card.querySelectorAll('.pick-alt')].map((el) => el.textContent);
            return rows.length >= 1 && rows.some((text) => text.includes('电车')) &&
              !!document.getElementById('pick-alts-hint').textContent;
          })()`],
          ["hover 就提示「同址 N 项」，并给双层高亮", `(async () => {
            ${PICK_HELPERS}
            const spot = window.__pickedSpot;
            if (!spot) return false;
            const p = window.__clientOf(spot.at[0], spot.at[1]);
            const tip = document.getElementById('tooltip');
            const frame = () => new Promise((r) => requestAnimationFrame(r));
            let halo = null;
            let edge = null;
            let text = '';
            // hover 走 rAF 节流：轮询几帧，别假设一帧内就画好。
            for (let i = 0; i < 8; i++) {
              window.__ptr('pointermove', p.x, p.y, 0);
              await frame();
              halo = document.querySelector('#hover-geo .hover-geo-halo');
              edge = document.querySelector('#hover-geo .hover-geo-edge');
              text = tip.style.display !== 'none' ? tip.textContent : '';
              if (halo && edge && text.includes('同址 ') && text.includes(' 项 · 点击展开')) return true;
              await frame();
            }
            return false;
          })()`],
          ["Alt+↑/↓ 在同址候选之间循环", `(() => {
            ${PICK_HELPERS}
            const spot = window.__pickedSpot;
            if (!spot) return false;
            window.__clickMap(spot.at[0], spot.at[1]);
            const menu = document.getElementById('pick-menu');
            if (menu && !menu.hidden) {
              const rows = [...menu.querySelectorAll('.pick-item')];
              const road = rows.find((b) => b.querySelector('small').textContent.includes('主干道'));
              (road || rows[0]).click();
            }
            const first = window.__sel();
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
            const second = window.__sel();
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }));
            const back = window.__sel();
            const card = document.getElementById('pick-alts');
            return !!first && !!second && second !== first && back === first && !card.hidden &&
              card.textContent.includes('Alt+↑↓');
          })()`],
          ["高倍细节层只在放大后出现，并贴着可见矩形", `(async () => {
            ${PICK_HELPERS}
            const vp = document.getElementById('viewport');
            const frame = () => new Promise((r) => requestAnimationFrame(r));
            const zoomTo = async (target) => {
              for (let i = 0; i < 40; i++) {
                if (window.__cam().zoom >= target) break;
                vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: vp.getBoundingClientRect().left + vp.clientWidth / 2, clientY: vp.getBoundingClientRect().top + vp.clientHeight / 2, bubbles: true, cancelable: true }));
              }
              for (let i = 0; i < 12; i++) await frame();
            };
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            // 1) 全图视图（fit，约 50%）：不该出现细节层
            document.getElementById('view-select').value = 'all';
            document.getElementById('view-select').dispatchEvent(new Event('change'));
            await wait(320);
            const fitHidden = window.__cityDetail().visible === false;
            // 2) 放大到 170% 以上：细节层出现，且覆盖整块可见视口
            await zoomTo(1.7);
            await wait(360);
            const d = window.__cityDetail();
            if (!d.visible) return false;
            const cam = window.__cam();
            const expectW = Math.min(vp.clientWidth / cam.zoom, 1600 - d.box.x);
            const expectH = Math.min(vp.clientHeight / cam.zoom, 1600 - d.box.y);
            const cssW = parseFloat(d.css[0]);
            const cssH = parseFloat(d.css[1]);
            const pr = d.backing[0] / cssW;
            const rectOk = Math.abs(cssW - expectW) < 3 && Math.abs(cssH - expectH) < 3;
            // 背板 = 可见区 × pr，pr = zoom × dpr（dpr 1..2）→ 屏幕像素 1:1。
            const prOk = pr >= cam.zoom - 0.05 && pr <= cam.zoom * 2.05;
            const lastOk = d.last && d.last.ms >= 0 && d.last.lines + d.last.blocks > 0;
            // 3) 缩放过程中收起（不拖着一条锐利矩形走）
            vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: vp.getBoundingClientRect().left + 40, clientY: vp.getBoundingClientRect().top + 40, bubbles: true, cancelable: true }));
            const hiddenOnWheel = window.__cityDetail().visible === false;
            await wait(360);
            return fitHidden && rectOk && prOk && lastOk && hiddenOnWheel && !!document.querySelector('#detail-canvas');
          })()`],
          ["分屏对比只读：点击不改变选中", `(() => {
            ${PICK_HELPERS}
            const compare = document.getElementById('chk-compare');
            compare.checked = true;
            compare.dispatchEvent(new Event('change'));
            const before = window.__sel();
            window.__clickMap(880, 720);
            const after = window.__sel();
            const menu = document.getElementById('pick-menu');
            compare.checked = false;
            compare.dispatchEvent(new Event('change'));
            return after === before && (!menu || menu.hidden);
          })()`],
          ["绘制工具在松手时落点，拖动不会误落", `(() => {
            ${PICK_HELPERS}
            const tool = (name) => document.querySelector('#tool-group button[data-tool="' + name + '"]');
            if (!tool('draw_line')) return false;
            tool('draw_line').click();
            const preview = () => document.querySelector('#svg-main polyline[stroke="#38bdf8"][stroke-dasharray="6 4"]');
            window.__clickMap(620, 900);
            window.__clickMap(700, 900);
            const before = preview() ? preview().getAttribute('points') : '';
            const vertices = (before.match(/,/g) || []).length;
            // 从线附近按住拖动：应当只平移、不落点。
            window.__dragMap(760, 900, 70, 0);
            const after = preview() ? preview().getAttribute('points') : '';
            tool('select').click();
            return vertices >= 2 && after === before && !preview();
          })()`],
          ["layout collapse / map-only", layoutCheck],
          ["gallery opens", "(document.getElementById('btn-ic-gallery').click(), document.getElementById('ic-modal-backdrop').style.display === 'flex')"],
          ["gallery image", "(async()=>{await new Promise(r=>setTimeout(r,400));return document.getElementById('modal-ic-img').naturalWidth>0;})()"],
          ["gallery closes", "(document.getElementById('btn-close-modal').click(), document.getElementById('ic-modal-backdrop').style.display !== 'flex')"],
          ["交通模式放大后不显示用地名称", `(async () => {
            const v = document.getElementById('viewport');
            for (let i = 0; i < 24 && parseInt(document.getElementById('zoom-readout').textContent) < 170; i++) {
              v.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: v.clientWidth / 2, clientY: v.clientHeight / 2, bubbles: true, cancelable: true }));
            }
            await new Promise((r) => setTimeout(r, 500));
            const zoom = parseInt(document.getElementById('zoom-readout').textContent);
            return zoom >= 150 &&
              document.querySelectorAll('#svg-main .zoning-district-label').length === 0 &&
              document.querySelectorAll('#svg-main .zoning-block-label').length === 0 &&
              document.querySelectorAll('#svg-main .metro-station').length === ${expectedStandaloneStations};
          })()`],
          ["关掉全部路网后站点不再留在图上", `(() => {
            const chips = [...document.querySelectorAll('#route-cat-chips button')];
            const on = chips.filter((b) => b.dataset.state !== 'none');
            on.forEach((b) => b.click());
            const pins = document.querySelectorAll('#svg-main .fac-pin').length;
            const standalone = document.querySelectorAll('#svg-main .metro-station').length;
            const rings = document.querySelectorAll('#svg-main .metro-ring').length;
            const drawn = window.__drawnStrokes().length;
            on.forEach((b) => b.click());
            return on.length === chips.length && drawn === 0 && pins === 0 && standalone === 0 && rings === 0 &&
              document.querySelectorAll('#svg-main .fac-pin').length > 10;
          })()`],
          ["交通模式能把场站 / 设施标记整层收起", `(() => {
            const box = document.querySelector('#traffic-editor [data-layer="sites"]');
            if (!box || !box.checked) return false;
            const before = document.querySelectorAll('#svg-main .fac-pin').length;
            box.click();
            const pins = document.querySelectorAll('#svg-main .fac-pin').length;
            const standalone = document.querySelectorAll('#svg-main .metro-station').length;
            const arcs = document.querySelectorAll('#svg-main .fac-pin[data-metro-lines]:not([data-metro-lines=""])').length;
            const drawn = window.__drawnStrokes().length;
            box.click();
            const restored = document.querySelectorAll('#svg-main .fac-pin').length;
            return before > 10 && pins === 0 && standalone === 0 && arcs === 0 && drawn > 100 && restored === before;
          })()`],
          ["全景下注记屏幕恒定、低倍牌面收起", `(async () => {
            document.getElementById('view-select').value = 'all';
            document.getElementById('view-select').dispatchEvent(new Event('change'));
            await new Promise((r) => setTimeout(r, 1000));
            const svg = document.getElementById('svg-main');
            const zoom = Number(svg.dataset.zoom);
            const t = svg.querySelector('text.feat-label');
            // 屏幕恒定 = 用户单位字号 × 缩放恒等于基准字号（也是导出图纸拿到的字号）
            const onPaper = t ? Math.round(parseFloat(getComputedStyle(t).fontSize) * zoom * 10) / 10 : null;
            const shields = [...svg.querySelectorAll('.route-shield')];
            const badges = [...svg.querySelectorAll('.reserve-badge')];
            const hiddenAll = (list) => list.length > 0 && list.every((el) => getComputedStyle(el).display === 'none');
            const gatedCount = svg.querySelectorAll('.zoom-gated').length;
            const ok = !!t && zoom > 0 && zoom <= 0.6 && Math.abs(onPaper - 13) < 1.6 &&
              svg.classList.contains('is-overview') && hiddenAll(shields) && hiddenAll(badges) &&
              gatedCount === shields.length + badges.length;
            if (!ok) {
              throw new Error('zoom=' + zoom + ' readout=' + document.getElementById('zoom-readout').textContent +
                ' onPaper=' + onPaper + ' overview=' + svg.classList.contains('is-overview') +
                ' shields=' + shields.length + ' badges=' + badges.length + ' gated=' + gatedCount);
            }
            return true;
          })()`],
          ["关掉场站标记后公交细点不再留缺点空洞", `(() => {
            const stops = document.getElementById('chk-stops');
            if (stops && !stops.checked) { stops.checked = true; stops.dispatchEvent(new Event('change')); }
            const sites = document.querySelector('#traffic-editor [data-layer="sites"]');
            if (!sites || !sites.checked) return false;
            const withSites = window.__cityStopDots();
            sites.click();
            const noSites = window.__cityStopDots();
            sites.click();
            const back = window.__cityStopDots();
            const sitesOn = document.querySelectorAll('#svg-main .fac-pin').length;
            if (!(withSites > 10 && noSites >= withSites && back === withSites && sitesOn > 10)) {
              throw new Error('with=' + withSites + ' without=' + noSites + ' back=' + back + ' pins=' + sitesOn + ' stopsChk=' + !!(stops && stops.checked) + ' siteChk=' + sites.checked);
            }
            return true;
          })()`],
          ["左栏图层组全关后站点同样退场", `(() => {
            const keys = ['road', 'rail', 'transit', 'airwater', 'sites'];
            const boxes = keys.map((k) => document.querySelector('[data-layer="' + k + '"]')).filter(Boolean);
            if (boxes.length !== keys.length) return false;
            const saved = boxes.map((b) => b.checked);
            boxes.forEach((b) => { if (b.checked) { b.checked = false; b.dispatchEvent(new Event('change')); } });
            const drawn = window.__drawnStrokes().length;
            const pins = document.querySelectorAll('#svg-main .fac-pin').length;
            const rings = document.querySelectorAll('#svg-main .metro-station').length;
            const arcs = document.querySelectorAll('#svg-main .fac-pin[data-metro-lines]:not([data-metro-lines=""])').length;
            boxes.forEach((b, i) => { if (b.checked !== saved[i]) { b.checked = saved[i]; b.dispatchEvent(new Event('change')); } });
            const back = document.querySelectorAll('#svg-main .fac-pin').length;
            return drawn === 0 && pins === 0 && rings === 0 && arcs === 0 && back > 10;
          })()`],
        ],
      },
      {
        name: "city-zoning",
        url: cityUrl(BASE + "/city.html?mode=zoning"),
        ready: "window.__blockCount() > 10",
        checks: [
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["mode is zoning", "document.querySelector('.app').dataset.mode === 'zoning'"],
          ["blocks at P5", `window.__blockCount() === ${activeBlocks(5)}`],
          ["facility pins at P5", `document.querySelectorAll('#svg-main .fac-pin').length === ${activeFacilities(5)}`],
          ["用地模式也显示地铁站圆环", `(() => {
            const facilityStations = document.querySelectorAll('#svg-main .fac-pin[data-metro-lines]:not([data-metro-lines=""])').length;
            const standalone = document.querySelectorAll('#svg-main .metro-station').length;
            return facilityStations === ${expectedMetroFacilityStations} && standalone === ${expectedStandaloneStations};
          })()`],
          ["traffic cards hidden", `(() => {
            const cards = [...document.querySelectorAll('[data-modes]')];
            return cards.filter(el => (el.dataset.modes || '').split(' ').includes('traffic'))
              .every(el => getComputedStyle(el).display === 'none');
          })()`],
          ["用地左栏 = 阶段对比 + 用地编辑", `(() => {
            const rail = document.querySelector('.rail-left .rail-scroll');
            const cards = [...rail.children].filter(el => getComputedStyle(el).display !== 'none');
            const editor = document.getElementById('zoning-editor');
            return cards[1]?.id === 'card-compare' && cards[2]?.id === 'zoning-editor' && editor.open &&
              getComputedStyle(document.getElementById('traffic-editor')).display === 'none' &&
              getComputedStyle(document.getElementById('card-filters')).display === 'none' &&
              document.getElementById('card-search').closest('#zoning-editor') === editor;
          })()`],
          ["阶段对比在用地模式可用且分屏只画用地", `(() => {
            const compare = document.getElementById('chk-compare');
            compare.checked = true;
            compare.dispatchEvent(new Event('change'));
            const scenes = document.querySelectorAll('#svg-main .compare-scene').length;
            const blocks = window.__blockCount();
            compare.checked = false;
            compare.dispatchEvent(new Event('change'));
            return scenes === 2 && blocks >= ${activeBlocks(5)};
          })()`],
          ["guide copy", "document.getElementById('guide-body').innerText.length > 20"],
          ["no contract warnings", "!document.getElementById('contract-warning')"],
          ["P1 switch", selectPhase(1, activeBlocks(1))],
          ["P2 switch", selectPhase(2, activeBlocks(2))],
          ["P3 switch", selectPhase(3, activeBlocks(3))],
          ["P4 switch", selectPhase(4, activeBlocks(4))],
          ["P5 switch", selectPhase(5, activeBlocks(5))],
          ["All zoning presentation colors match", `(() => {
            const palette = ${JSON.stringify(zonePalette)};
            const blocks = window.__cityPickables ? window.__cityPickables().blocks.map((b) => ({ subType: b.subType, fill: b.color }))
              : [...document.querySelectorAll('#svg-main polygon[data-zone-type]')].map((el) => ({ subType: el.dataset.zoneType, fill: el.getAttribute('fill') }));
            return blocks.every((block) => block.fill === palette[block.subType]);
          })()`],
          ["land-use structure bar", "document.querySelectorAll('#landuse-bar span').length >= 3 && document.querySelectorAll('#landuse-legend .landuse-row').length >= 3"],
          ["用地模式只留用地标注（无路名 / 预留角标）", `(() => {
            const trafficLabels = [...document.querySelectorAll('#svg-main text.feat-label')]
              .filter(t => !t.classList.contains('zoning-block-label'));
            const zoningTexts = document.querySelectorAll('#svg-main .zoning-district-label, #svg-main .zoning-block-label, #svg-main .fac-label').length;
            return trafficLabels.length === 0 &&
              document.querySelectorAll('#svg-main .reserve-badge').length === 0 &&
              zoningTexts > 0;
          })()`],
          ["Roads drawn as context, shorelines off", "(() => { const layer = document.querySelector('#svg-main .layer-traffic'); return layer && window.__subCount('road_') > 10 && document.querySelectorAll('#svg-main .shore-group').length === 0 && layer.style.pointerEvents === 'none'; })()"],
          ["District view opens the matching phase", `(() => {
            const p4 = document.querySelector('#phase-group button[data-phase="4"]');
            const select = document.getElementById('view-select');
            if (!p4 || p4.disabled || !select) return true;
            document.querySelector('#phase-group button[data-phase="1"]').click();
            select.value = 's6';
            select.dispatchEvent(new Event('change'));
            return document.getElementById('phase-hud').textContent.includes('P4 ') &&
              document.getElementById('view-select').value === 's6';
          })()`],
          ["用地模式放大后仍然显示街区名", `(async () => {
            const v = document.getElementById('viewport');
            for (let i = 0; i < 24 && parseInt(document.getElementById('zoom-readout').textContent) < 170; i++) {
              v.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: v.clientWidth / 2, clientY: v.clientHeight / 2, bubbles: true, cancelable: true }));
            }
            await new Promise((r) => setTimeout(r, 500));
            const zoom = parseInt(document.getElementById('zoom-readout').textContent);
            return zoom >= 150 && document.querySelectorAll('#svg-main .zoning-block-label').length > 0;
          })()`],
          ["layout collapse / map-only", layoutCheck],
          ["Search later-phase facility from P1", `(() => {
            document.querySelector('#phase-group button[data-phase="1"]').click();
            const input = document.getElementById('city-search');
            input.value = 'FAC_S9_FREIGHT';
            input.dispatchEvent(new Event('input'));
            const result = document.querySelector('#city-search-results button[data-id="FAC_S9_FREIGHT"]');
            if (!result) return true;
            result.click();
            const access = document.getElementById('btn-site-access');
            return document.getElementById('phase-hud').textContent.includes('P5 ') &&
              document.getElementById('zf-name').value === '东溟重载编组站' &&
              !!access && access.textContent.includes('东溟货站专用联络路') &&
              !document.querySelector('#z-insp-form a[href*="traffic.html"]');
          })()`],
          ["Facility access jumps to the road on the same page", `(() => {
            const access = document.getElementById('btn-site-access');
            if (!access) return true;
            const roadName = access.textContent;
            access.click();
            return document.getElementById('f-name').value.includes(roadName) &&
              new URL(location.href).searchParams.get('kind') === 'feature' &&
              !document.getElementById('insp-form').style.display.includes('none');
          })()`],
          ["Northwest facilities retire before P4", `(() => {
            const select = phase => document.querySelector('#phase-group button[data-phase="' + phase + '"]').click();
            const plant = () => document.querySelector('[data-fac-id="FAC_UT3"]');
            select(3);
            const visibleBefore = Boolean(plant());
            select(4);
            const zoneIds = () => new Set(window.__blockIds());
            return visibleBefore && !plant() && !zoneIds().has('ZB_P2_NW_HVY_N') &&
              [...zoneIds()].some((id) => id.startsWith('ZB_S2_NWC_RESTORE_'));
          })()`],
          ["点击街区色块内部选中街区（几何拾取）", `(() => {
            ${PICK_HELPERS}
            const button = document.querySelector('#phase-group button[data-phase="5"]');
            if (button && !button.disabled) button.click();
            const target = window.__blockInside();
            if (!target) return false;
            window.__clearSel();
            window.__clickMap(target.at[0], target.at[1]);
            const menu = document.getElementById('pick-menu');
            if (menu && !menu.hidden) {
              const rows = [...menu.querySelectorAll('.pick-item')];
              const blockRow = rows.find((el) => el.querySelector('small').textContent.includes(target.id));
              (blockRow || rows[0]).click();
            }
            const zoneField = getComputedStyle(document.getElementById('zwrap-zt')).display !== 'none';
            return document.getElementById('z-insp-form').style.display !== 'none' && zoneField &&
              window.__sel() === target.id && !!document.getElementById('zf-name').value;
          })()`],
        ],
      },
      {
        name: "city-integrated",
        url: cityUrl(BASE + "/city.html?mode=integrated&phase=5"),
        ready: "window.__blockCount() > 10",
        checks: [
          ["mode is integrated", "document.querySelector('.app').dataset.mode === 'integrated'"],
          ["blocks + roads + rail + sites together", `(() => {
            const svg = document.getElementById('svg-main');
            return window.__blockCount() > 100 &&
              window.__subCount('road_') > 20 &&
              window.__subCount('rail_') > 3 &&
              svg.querySelectorAll('.fac-pin').length > 100;
          })()`],
          ["Layer order: blocks below roads below sites", `(() => {
            const svg = document.getElementById('svg-main');
            if (window.__cityRenderer && window.__cityRenderer() === 'canvas') {
              // 画布模式：blocks/roads 都在 #scene-canvas（drawScene 保证策略→块→线
              // 的层序）；画布节点必须位于底图与 SVG 之间，设施层留在 SVG 顶部。
              const stage = document.getElementById('stage');
              const kids = [...stage.children];
              const canvas = document.getElementById('scene-canvas');
              const svgEl2 = document.getElementById('svg-main');
              const site = svg.querySelector('.facility-layer');
              return !!canvas && !!site &&
                kids.indexOf(canvas) === kids.indexOf(document.getElementById('img-master')) + 1 &&
                kids.indexOf(svgEl2) > kids.indexOf(canvas);
            }
            const top = id => { const el = svg.querySelector(id); return el ? [...svg.children].indexOf(el.closest('g')) : -1; };
            const block = top('.block-layer');
            const road = top('.layer-traffic');
            const site = top('.facility-layer');
            return block >= 0 && road > block && site > road;
          })()`],
          ["Merged hub marker is unique", `(() => {
            const svg = document.getElementById('svg-main');
            return svg.querySelectorAll('[data-fac-id="FAC_S6_HUB"]').length === 1 &&
              svg.querySelectorAll('[data-feature-id="TN_EAST_HUB"]').length === 0;
          })()`],
          ["No two site markers within 4px", `(() => {
            const pins = [...document.querySelectorAll('#svg-main .fac-pin')]
              .map(pin => { const c = pin.querySelector('circle'); return [Number(c.getAttribute('cx')), Number(c.getAttribute('cy'))]; });
            for (let i = 0; i < pins.length; i++) {
              for (let j = i + 1; j < pins.length; j++) {
                if (Math.hypot(pins[i][0] - pins[j][0], pins[i][1] - pins[j][1]) <= 4) return false;
              }
            }
            return true;
          })()`],
          ["Depot site lists both traffic roles", `(() => {
            const input = document.getElementById('city-search');
            input.value = '宣中西公交电车停保场';
            input.dispatchEvent(new Event('input'));
            const rows = [...document.querySelectorAll('#city-search-results .search-result')];
            const hit = rows.find(row => row.dataset.id === 'FAC_S2_WEST_DEPOT');
            if (!hit) return false;
            hit.click();
            const card = document.getElementById('site-card');
            return card.innerText.includes('TN_DEP_S2W') &&
              card.innerText.includes('TN_TRAM_DEP_W') &&
              document.querySelectorAll('[data-fac-id="FAC_S2_WEST_DEPOT"]').length === 1;
          })()`],
          ["Only one object selected at a time", `(() => {
            ${PICK_HELPERS}
            // 收起交通与设施，只留色块：点击落在街区内部，只开用地检查器。
            const keys = ['road', 'rail', 'transit', 'airwater'];
            const saved = keys.map((key) => {
              const el = document.querySelector('[data-layer="' + key + '"]');
              return { el, checked: el && el.checked };
            });
            const sites = document.getElementById('chk-layer-sites');
            const sitesSaved = sites.checked;
            if (sites.checked) { sites.checked = false; sites.dispatchEvent(new Event('change')); }
            saved.forEach((s) => { if (s.el && s.el.checked) { s.el.checked = false; s.el.dispatchEvent(new Event('change')); } });
            const target = window.__blockInside();
            if (!target) return false;
            window.__clearSel();
            window.__clickMap(target.at[0], target.at[1]);
            const menu = document.getElementById('pick-menu');
            if (menu && !menu.hidden) {
              const rows = [...menu.querySelectorAll('.pick-item')];
              const blockRow = rows.find((el) => el.querySelector('small').textContent.includes(target.id));
              (blockRow || rows[0]).click();
            }
            const zoningForm = document.getElementById('z-insp-form').style.display !== 'none';
            const trafficForm = document.getElementById('insp-form').style.display !== 'none';
            const zoneField = getComputedStyle(document.getElementById('zwrap-zt')).display !== 'none';
            const picked = window.__sel();
            saved.forEach((s) => { if (s.el && s.checked) { s.el.checked = true; s.el.dispatchEvent(new Event('change')); } });
            if (sitesSaved) { sites.checked = true; sites.dispatchEvent(new Event('change')); }
            return zoningForm && !trafficForm && zoneField && picked === target.id;
          })()`],
          ["Escape clears the selection", `(() => {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return document.getElementById('insp-empty').style.display !== 'none' &&
              document.getElementById('z-insp-form').style.display === 'none' &&
              !new URL(location.href).searchParams.get('sel');
          })()`],
          ["Mode switch keeps the phase", `(() => {
            document.querySelector('#mode-group button[data-mode="traffic"]').click();
            const ok = document.getElementById('phase-hud').textContent.includes('P5 ') &&
              document.querySelector('.app').dataset.mode === 'traffic';
            document.querySelector('#mode-group button[data-mode="integrated"]').click();
            return ok;
          })()`],
          ["综合筛选 presets rewrite the layer groups", `(() => {
            const chip = document.querySelector('#filter-chips button[data-filter="landuse"]');
            if (!chip) return false;
            chip.click();
            const group = (key) => document.querySelector('[data-layer="' + key + '"]').checked;
            const zoningForm = group('zones') && group('road') && !group('rail') && !group('transit') && !group('airwater');
            const active = document.querySelector('#filter-chips button.active')?.dataset.filter;
            const readMode = document.querySelector('#read-mode-group button.active')?.dataset.read;
            document.querySelector('#filter-chips button[data-filter="all"]').click();
            return zoningForm && active === 'landuse' && readMode === 'skeleton';
          })()`],
          ["Manual layer toggle clears the preset highlight", `(() => {
            const rail = document.querySelector('[data-layer="rail"]');
            rail.checked = true;
            rail.dispatchEvent(new Event('change'));
            return document.querySelector('#filter-chips button.active') === null &&
              window.__subCount('rail_') > 0;
          })()`],
          ["综合的「设施 / 场站」勾选真的管住站点", `(() => {
            const box = document.getElementById('chk-layer-sites');
            if (!box || !box.checked || box.dataset.layer !== 'sites') return false;
            const before = document.querySelectorAll('#svg-main .fac-pin').length;
            box.click();
            const pins = document.querySelectorAll('#svg-main .fac-pin').length;
            const standalone = document.querySelectorAll('#svg-main .metro-station').length;
            const drawn = window.__drawnStrokes().length;
            box.click();
            const restored = document.querySelectorAll('#svg-main .fac-pin').length;
            return before > 100 && pins === 0 && standalone === 0 && drawn > 100 && restored === before;
          })()`],
          ["岸线在图层面板按需叠加，且不压暗其它图层", `(() => {
            const shore = document.querySelector('[data-layer="shore"]');
            if (!shore || shore.checked) return false;
            const gwyBefore = window.__gwyCount();
            shore.checked = true;
            shore.dispatchEvent(new Event('change'));
            const shown = document.querySelectorAll('#svg-main .shore-group').length > 5;
            const dimmed = document.getElementById('svg-main').classList.contains('highlight-shore');
            const legend = getComputedStyle(document.getElementById('hud-shore-legend')).display !== 'none';
            const hidden = Number((/已隐藏 (\\d+) 条/.exec(document.getElementById('shore-legend-body').textContent) || [])[1] || 0);
            const gwyAfter = window.__gwyCount();
            shore.checked = false;
            shore.dispatchEvent(new Event('change'));
            return shown && !dimmed && legend && hidden >= 1 && gwyAfter === gwyBefore - hidden &&
              document.querySelectorAll('#svg-main .shore-group').length === 0 &&
              window.__gwyCount() === gwyBefore;
          })()`],
          ["canvas 位图有内容且阶段往返命中缓存", `(() => {
            if (!window.__cityRenderer || window.__cityRenderer() !== 'canvas') return true; // svg 模式跳过
            const c = document.getElementById('scene-canvas');
            const g = c.getContext('2d', { willReadFrequently: true });
            const d = g.getImageData(0, 0, c.width, c.height).data;
            let painted = 0;
            for (let i = 3; i < d.length; i += 4) if (d[i] > 0) painted++;
            if (painted < 10000) return false;
            const before = window.__cityCanvasStats();
            for (const p of [1, 5, 1, 5]) document.querySelector('#phase-group button[data-phase="' + p + '"]').click();
            const after = window.__cityCanvasStats();
            return after.hits > before.hits; // 命中 ≥1（guide §7）
          })()`],
          ["Single label solver leaves no overlapping labels", `(() => {
            document.getElementById('btn-clear-sel').click();
            // 只看真在画布上出现的文字：被缩放阈值收起的牌面（.zoom-gated）仍在 DOM 里
            // （导出要用），拿它们的几何跟标签比会误报压盖。
            const boxes = [...document.querySelectorAll('#svg-main text')]
              .filter(t => !t.checkVisibility || t.checkVisibility({ checkVisibilityCSS: true, checkOpacity: false }))
              .map(t => {
                const b = t.getBBox();
                return { x0: b.x, y0: b.y, x1: b.x + b.width, y1: b.y + b.height };
              });
            for (let i = 0; i < boxes.length; i++) {
              for (let j = i + 1; j < boxes.length; j++) {
                const a = boxes[i], b = boxes[j];
                if (!(a.x1 <= b.x0 || a.x0 >= b.x1 || a.y1 <= b.y0 || a.y0 >= b.y1)) return false;
              }
            }
            return boxes.length > 5;
          })()`],
          ["Both draft chips report state", `(() => {
            const traffic = document.getElementById('save-status');
            const zoning = document.getElementById('save-status-zoning');
            return !!traffic && !!zoning && traffic.textContent.length > 0 && zoning.textContent.length > 0 &&
              !!document.querySelector('.draft-chip');
          })()`],
          ["Single label solver places every label once", `(() => {
            document.getElementById('btn-clear-sel').click();
            const svg = document.getElementById('svg-main');
            const labels = [...svg.querySelectorAll('text.feat-label')].filter(t => !t.checkVisibility || t.checkVisibility({ checkVisibilityCSS: true, checkOpacity: false }));
            const keys = new Set(labels.map(t => t.getAttribute('x') + ':' + t.getAttribute('y')));
            // 视口越小、恒定字号占的地图单位越大，能塞下的标签本来就越少：这里只验“成批且不重复”。
            const ok = labels.length > 5 && keys.size === labels.length &&
              svg.querySelectorAll('g.label-layer').length === 0;
            if (!ok) throw new Error('feat-labels=' + labels.length + ' unique=' + keys.size + ' zoom=' + svg.dataset.zoom);
            return true;
          })()`],
          ["快捷键：? 开总览、Esc 先关面板再清选中", `(() => {
            ${PICK_HELPERS}
            const key = (k, extra) => window.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true }, extra || {})));
            // 先拿到一个选中（点第一个设施标记）
            const site = window.__cityPickables().sites[0];
            if (!site) return false;
            window.__clickMap(site.coords[0][0], site.coords[0][1]);
            // 全图视图下 8px 容差会换算成几十个地图单位，多半会先弹同址选单：取第一项。
            const menu = document.getElementById('pick-menu');
            if (menu && !menu.hidden) menu.querySelector('.pick-item').click();
            const before = window.__sel();
            if (!before) return false;
            key('?');
            const el = document.getElementById('kbd-help');
            if (!el) return false;
            const open = !el.hidden;
            const rows = el.querySelectorAll('.kbd-row').length;
            const groups = el.querySelectorAll('.kbd-group').length;
            const kbdText = el.textContent;
            key('Escape');
            const closed = el.hidden;
            const kept = window.__sel() === before;
            key('Escape');
            const cleared = window.__sel() === null;
            return open && closed && rows >= 20 && groups === 4 && kept && cleared &&
              kbdText.includes('同址下一个要素') && kbdText.includes('阶段对比');
          })()`],
          ["快捷键：数字切阶段、[ ] 翻阶段、M 换模式、S 岸线、C 分屏", `(() => {
            ${PICK_HELPERS}
            const key = (k) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
            const hud = () => document.getElementById('phase-hud').textContent;
            // 选单开着时按键归选单（Esc 只关菜单），先清干净再测快捷键。
            const menu = document.getElementById('pick-menu');
            if (menu && !menu.hidden) key('Escape');
            key('3');
            const p3 = hud().includes('P3 ');
            key(']');
            const p4 = hud().includes('P4 ');
            key('1');
            const p1 = hud().includes('P1 ');
            key('0');
            const viewAll = document.getElementById('view-select').value === 'all';
            // 岸线按阶段出现：P1 没有岸段，先在 P5 验，再回到 P1 验其它项。
            key('5');
            key('s');
            const shoreOn = document.querySelector('[data-layer="shore"]').checked &&
              document.querySelectorAll('#svg-main .shore-group').length > 0;
            key('s');
            const shoreOff = document.querySelector('[data-layer="shore"]').checked === false;
            key('c');
            const compareOn = document.getElementById('chk-compare').checked &&
              document.querySelectorAll('#svg-main .compare-scene').length === 2;
            key('c');
            const compareOff = document.getElementById('chk-compare').checked === false;
            const modeBefore = document.querySelector('.app').dataset.mode;
            key('m');
            const modeAfter = document.querySelector('.app').dataset.mode;
            key('m');
            key('m');
            key('5');
            const restored = document.querySelector('.app').dataset.mode === modeBefore && hud().includes('P5 ');
            return p3 && p4 && p1 && viewAll && shoreOn && shoreOff && compareOn && compareOff &&
              modeAfter !== modeBefore && restored;
          })()`],
          ["快捷键：输入框里打字不触发", `(() => {
            const input = document.getElementById('city-search');
            input.focus();
            const before = document.getElementById('phase-hud').textContent;
            input.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
            const after = document.getElementById('phase-hud').textContent;
            input.blur();
            return before === after;
          })()`],
        ],
      },
    ];

    for (const page of pages) {
      await cdp.send("Page.navigate", { url: page.url });
      try {
        await cdp.waitFor(page.ready);
      } catch (error) {
        for (const e of cdp.errors) console.error(`[FAIL] ${page.name}: ${e}`);
        try {
          const counts = await cdp.eval("(()=>{const s=document.getElementById('svg-main');return {html:s.innerHTML.length,children:s.children.length,tags:Array.from(s.querySelectorAll('*')).reduce((a,e)=>(a[e.tagName]=(a[e.tagName]||0)+1,a),{})};})()");
          console.error(`[DEBUG] ${page.name}: ${JSON.stringify(counts)}`);
        } catch (e) { console.error("[DEBUG] failed", e.message); }
        throw error;
      }
      for (const [label, expression] of page.checks) {
        try {
          const result = await cdp.eval(expression);
          if (!result) throw new Error("returned false");
          console.log(`[OK] ${page.name}: ${label}`);
        } catch (error) {
          failed = true;
          console.error(`[FAIL] ${page.name}: ${label} -> ${error.message}`);
        }
      }
      if (cdp.errors.length) {
        failed = true;
        for (const error of cdp.errors) console.error(`[FAIL] ${page.name}: ${error}`);
        cdp.errors = [];
      }
    }

    // ---- legacy links ------------------------------------------------------
    try {
      const cases = [
        ["/traffic.html?phase=5&sel=TR_M1", "/city.html?mode=traffic&phase=5&sel=TR_M1"],
        ["/zoning.html?phase=5&kind=fac&sel=FAC_S6_HUB", "/city.html?mode=zoning&phase=5&kind=fac&sel=FAC_S6_HUB"],
        ["/traffic.html", "/city.html?mode=traffic"],
      ];
      for (const [from, expected] of cases) {
        const response = await fetch(BASE + from, { redirect: "manual" });
        const location = response.headers.get("location");
        if (response.status !== 302 || location !== expected) {
          throw new Error(`${from} -> ${response.status} ${location} (expected 302 ${expected})`);
        }
      }
      console.log("[OK] legacy: traffic.html / zoning.html return 302 to city.html");
    } catch (error) {
      failed = true;
      console.error("[FAIL] legacy redirects: " + error.message);
    }

    try {
      await cdp.send("Page.navigate", { url: BASE + "/traffic.html?phase=2&sel=TR_M1" });
      await cdp.waitFor("location.pathname.endsWith('/city.html') && location.search.includes('mode=traffic')");
      await cdp.waitFor("document.getElementById('f-name')?.value?.includes('1号线')");
      console.log("[OK] legacy: browser follow keeps the selection and phase");
    } catch (error) {
      failed = true;
      console.error("[FAIL] legacy selection carry-over: " + error.message);
    }

    // ---- Carto unity: the same built observation in every phase -----------
    try {
      const cartoSnapshot = JSON.parse(readFileSync(join(process.cwd(), "data", "carto-current.json"), "utf8"));
      const unitySample = cartoSnapshot.roads.features.find((f) => f.id === "CR001_0") || cartoSnapshot.roads.features[0];
      const unity = {
        roads: cartoSnapshot.roads.features.length,
        buildings: cartoSnapshot.buildings.length,
        cells: (cartoSnapshot.zoning || []).reduce((n, z) => n + (z.cells || 0), 0),
        sites: cartoSnapshot.sites.length,
        unmatched: (cartoLinks?.sites?.site || []).filter((x) => !x).length,
        sampleId: unitySample.id,
        sampleD: "M" + unitySample.coords.map(([x, y]) => x.toFixed(3) + "," + y.toFixed(3)).join("L"),
      };
      for (const phase of [1, 2, 3, 4, 5]) {
        await cdp.send('Page.navigate', { url: cityUrl(BASE + '/city.html?mode=integrated&phase=' + phase) });
        await cdp.waitFor("document.querySelectorAll('#svg-main .layer-observed .obs-road').length > 100");
        const got = await cdp.eval(`(() => ({
          roads: document.querySelectorAll('#svg-main .layer-observed .obs-road').length,
          buildings: document.querySelectorAll('#svg-main .layer-observed .obs-building').length,
          sites: document.querySelectorAll('#svg-main .layer-observed .obs-site').length,
          readout: document.getElementById('count-readout').textContent,
          drawn: window.__cityDrawn().length,
          leaked: ["S1_ORG_L1","S1_ORG_L2","S1_ORG_L3","S1_ORG_L4","S1_ORG_L5","S1_ORG_L6","S1_ORG_L7","S1_ORG_R1","S1_ORG_R2","S1_ORG_R3","S1_ORG_R4","S1_ORG_R5","S1_ORG_R6","S1_ORG_L8","S1_ORG_L10","S1_ORG_L11","S1_ORG_L12","S1_ORG_R7","S1_ORG_L13","S1_ORG_R8","S1_ORG_L14","S1_ORG_L15","S1_ORG_R9","S1_ORG_R10","S1_ORG_L16","S1_BUILT_000","S1_BUILT_002","S1_BUILT_003","S1_BUILT_009","S1_BUILT_014","S1_BUILT_015","S1_BUILT_016","S1_BUILT_017","S1_BUILT_019","S1_BUILT_020","S1_BUILT_023","S1_BUILT_025","S1_BUILT_027","S1_BUILT_028","S1_BUILT_029","S1_BUILT_030","S1_BUILT_033","S1_BUILT_034","S1_BUILT_037","S1_BUILT_038","S1_BUILT_041","S1_BUILT_043","S1_BUILT_045","S1_BUILT_046","S1_BUILT_048","S1_BUILT_050","S1_BUILT_051","S1_BUILT_052","S1_BUILT_H01","S1_BUILT_H02","S1_BUILT_H03","S1_BUILT_H04","S1_BUILT_H05","S1_BUILT_H06","S1_BUILT_H07","S1_BUILT_H08","S1_BUILT_H09","S1_BUILT_H10","S1_BUILT_H11","AR_S1_RAD"].filter((id) => window.__cityDrawn().some((l) => l.id === id)).length,
        }))()`);
        if (got.roads !== unity.roads || got.buildings !== unity.buildings || got.sites !== unity.unmatched) {
          throw new Error('phase ' + phase + ' observation mismatch ' + JSON.stringify(got));
        }
        if (!got.readout.includes('实建 ' + unity.roads + ' 段路') || !got.readout.includes(unity.buildings + ' 栋')) {
          throw new Error('phase ' + phase + ' readout ' + got.readout);
        }
        if (got.leaked !== 0) throw new Error('phase ' + phase + ' built plan road leaked into traffic layer');
      }
      // raw vertices, not a smoothed copy
      const raw = await cdp.eval(`document.querySelector('#svg-main .layer-observed .obs-road[data-obs-id="${unity.sampleId}"]')?.getAttribute('d') || ''`);
      if (raw !== unity.sampleD) throw new Error('observed road geometry is not the raw snapshot polyline');
      // partial overlap keeps only the unbuilt residual
      const resCheck = await cdp.eval(`(() => { const l = window.__cityDrawn().find((x) => x.id === 'AR_S1_ARC'); return l ? l.pts.length : -1; })()`);
      const arcLink = cartoLinks?.roads?.plan?.AR_S1_ARC;
      const residualParts = arcLink?.state === "partial" ? arcLink.residual : null;
      if (resCheck !== (residualParts ? residualParts[residualParts.length - 1].length : -1)) {
        throw new Error('partial road residual not drawn: ' + resCheck);
      }
      // zoning mode: the 7400 painted cells are drawn too; traffic mode: no buildings
      await cdp.send('Page.navigate', { url: cityUrl(BASE + '/city.html?mode=zoning&phase=1') });
      await cdp.waitFor("document.querySelectorAll('#svg-main .layer-observed .obs-cell').length > 0");
      const zc = await cdp.eval("[...document.querySelectorAll('#svg-main .layer-observed .obs-cell')].reduce((n, e) => n + Number(e.dataset.obsCells || 0), 0)");
      if (zc !== unity.cells) throw new Error('zoning cells ' + zc + ' !== ' + unity.cells);
      await cdp.send('Page.navigate', { url: cityUrl(BASE + '/city.html?mode=traffic&phase=5') });
      await cdp.waitFor("document.querySelectorAll('#svg-main .layer-observed .obs-road').length > 100");
      const tc = await cdp.eval("document.querySelectorAll('#svg-main .layer-observed .obs-building').length");
      if (tc !== 0) throw new Error('traffic mode draws buildings: ' + tc);
      // phase switching keeps the same observation
      await cdp.send('Page.navigate', { url: cityUrl(BASE + '/city.html?mode=integrated&phase=1') });
      await cdp.waitFor("document.querySelectorAll('#svg-main .layer-observed .obs-road').length > 100");
      await cdp.eval("document.querySelector('#phase-group button[data-phase=\"3\"]').click()");
      await sleep(150);
      const sw = await cdp.eval("document.querySelectorAll('#svg-main .layer-observed .obs-road').length");
      if (sw !== unity.roads) throw new Error('phase switch changed observation count ' + sw);
      console.log('[OK] city: Carto 实建观测在 P1–P5 一致（' + unity.roads + ' 段路 / ' + unity.buildings + ' 栋 / ' + unity.cells + ' 格）');
    } catch (error) {
      failed = true;
      console.error('[FAIL] city unify: ' + error.message);
    }
    // ---- proposal compare: left = 实建为准; observed roads pickable ----------
    try {
      const proposalList = await (await fetch(BASE + "/api/proposals")).json();
      const proposalId = proposalList?.proposals?.[0]?.id;
      if (!proposalId) {
        console.log("[SKIP] city: proposal compare as-built (no proposal present)");
      } else {
        cdp.errors = [];
        const builtPlanIds = new Set(Object.entries(cartoPlanRoadLinks).filter(([, l]) => l.state === "built").map(([id]) => id));
        await cdp.send("Page.navigate", { url: cityUrl(BASE + "/city.html?phase=2&mode=integrated&proposal=" + encodeURIComponent(proposalId)) });
        await cdp.waitFor("document.querySelectorAll('#svg-main .compare-scene').length === 2 && window.__cityPickables && window.__cityPickables().observed.length > 100");
        const cs = await cdp.eval('(() => { const gs = [...document.querySelectorAll("#svg-main .compare-scene")]; const spec = window.__cityCompare ? window.__cityCompare() : null; const leftIds = spec ? spec.leftLineIds : [...gs[0].querySelectorAll(".layer-traffic [data-feature-id]")].map((el) => el.dataset.featureId); return { scenes: gs.length, leftObs: gs[0]?.querySelectorAll(".obs-road").length || 0, rightObs: gs[1]?.querySelectorAll(".obs-road").length || 0, leftIds, observedPick: window.__cityPickables().observed.length, captions: [...document.querySelectorAll(".compare-label")].map((t) => t.textContent), hud: document.getElementById("phase-hud").textContent, counts: document.getElementById("count-readout").textContent }; })()');
        const builtLeak = cs.leftIds.filter((id) => builtPlanIds.has(id));
        if (cs.scenes !== 2 || cs.leftObs !== cartoSnapshotRoadCount || cs.rightObs !== 0 || cs.observedPick !== cartoSnapshotRoadCount || !cs.leftIds.length || builtLeak.length) throw new Error("proposal compare left-truth mismatch: " + JSON.stringify({ scenes: cs.scenes, leftObs: cs.leftObs, rightObs: cs.rightObs, observedPick: cs.observedPick, builtLeak }));
        if (!(cs.captions[0] || "").includes("实建为准") || !(cs.captions[1] || "").includes("提案 " + proposalId)) throw new Error("captions: " + JSON.stringify(cs.captions));
        if (!cs.hud.includes("提案对比") || !cs.counts.includes("实建 " + cartoSnapshotRoadCount + " 段路") || !cs.counts.includes("规划叠加")) throw new Error("hud/counts: " + cs.hud + " | " + cs.counts);
        console.log("[OK] city: 提案对比左=实建为准（obs " + cs.leftObs + " 段 + 规划余段 " + cs.leftIds.length + "），右无 obs，built 规划线无重叠");

        const pick = await cdp.eval('(() => { const lr = document.querySelector("#city-cmp-left rect"); const split = lr ? Number(lr.getAttribute("width")) : 1600; const obs = window.__cityPickables().observed; const sample = (t) => { const c = t.coords || []; return c.length ? [c[Math.floor(c.length / 2)], c[0]] : []; }; let chosen = null; let viaMenu = false; for (const t of obs) { for (const p of sample(t)) { if (p[0] > split - 4) continue; const hits = window.__cityPick(p[0], p[1]); if (hits.length === 1 && hits[0].kind === "obs-road" && hits[0].id === t.id) { chosen = { t, p }; break; } } if (chosen) break; } if (!chosen) { for (const t of obs) { for (const p of sample(t)) { if (p[0] > split - 4) continue; const hits = window.__cityPick(p[0], p[1]); if (hits.length > 1 && hits[0].kind === "obs-road") { chosen = { t, p }; viaMenu = true; break; } } if (chosen) break; } } if (!chosen) return null; window.__clickMap(chosen.p[0], chosen.p[1]); if (viaMenu) { const b = document.querySelector("#pick-menu .pick-item"); if (!b) return null; b.click(); } return { id: chosen.t.id, viaMenu, sel: window.__citySelection(), url: location.search }; })()');
        if (!pick || !pick.sel || pick.sel.kind !== "obs-road") throw new Error("observed road click did not select obs-road: " + JSON.stringify(pick));
        if (!pick.url.includes("sel=") || !pick.url.includes("kind=obsroad")) throw new Error("obs-road selection URL missing: " + pick.url);
        const detail = await cdp.eval('(() => ({ form: getComputedStyle(document.getElementById("obs-form")).display, insp: getComputedStyle(document.getElementById("insp-form")).display, name: document.getElementById("of-name").value, grade: document.getElementById("of-grade").value, len: document.getElementById("of-length").textContent, id: document.getElementById("of-id").textContent, src: document.getElementById("of-source").value, status: document.getElementById("of-status").value, plan: document.getElementById("of-plan").value, selEls: document.querySelectorAll(".obs-road.is-obs-selected").length, hasObs: document.getElementById("svg-main").classList.contains("has-obs-selection"), observedPick: window.__cityPickables().observed.length }))()');
        if (detail.form !== "block" || detail.insp !== "none" || detail.id !== pick.sel.id || !detail.name || !detail.grade.includes("road_") || !detail.len.endsWith(" m") || !detail.src.includes("Carto") || !detail.status) throw new Error("obs detail incomplete: " + JSON.stringify(detail));
        if (!detail.selEls || !detail.hasObs || detail.observedPick !== cartoSnapshotRoadCount) throw new Error("obs selection highlight/pick state wrong: " + JSON.stringify(detail));
        console.log("[OK] city: 实建道路可点选（" + pick.sel.id + " " + detail.name + " · " + detail.grade + " · " + detail.len + " · " + detail.status + "）");

        await cdp.eval("document.getElementById('btn-exit-proposal').click()");
        await cdp.waitFor("document.querySelectorAll('#svg-main .compare-scene').length === 0");
        await cdp.waitFor("document.querySelectorAll('#svg-main .layer-observed .obs-road').length === " + cartoSnapshotRoadCount);
        const afterExit = await cdp.eval("({ obs: document.querySelectorAll('#svg-main .layer-observed .obs-road').length, observedPick: window.__cityPickables().observed.length, form: getComputedStyle(document.getElementById('obs-form')).display, selKind: (window.__citySelection() || {}).kind || null })");
        if (afterExit.obs !== cartoSnapshotRoadCount || afterExit.observedPick !== cartoSnapshotRoadCount || afterExit.form !== "block" || afterExit.selKind !== "obs-road") throw new Error("exit proposal regression: " + JSON.stringify(afterExit));
        await cdp.eval("(() => { const c = document.getElementById('chk-compare'); c.checked = true; c.dispatchEvent(new Event('change')); })()");
        await cdp.waitFor("document.querySelectorAll('#svg-main .compare-scene').length === 2");
        const ordinary = await cdp.eval("(() => { const gs = [...document.querySelectorAll('#svg-main .compare-scene')]; return { l: gs[0].querySelectorAll('.obs-road').length, r: gs[1].querySelectorAll('.obs-road').length, observedPick: window.__cityPickables().observed.length, sel: window.__citySelection() }; })()");
        if (ordinary.l !== cartoSnapshotRoadCount || ordinary.r !== cartoSnapshotRoadCount || ordinary.observedPick !== 0 || ordinary.sel !== null) throw new Error("ordinary compare regression: " + JSON.stringify(ordinary));
        await cdp.eval("document.getElementById('chk-compare').click()");
        await cdp.waitFor("document.querySelectorAll('#svg-main .compare-scene').length === 0");
        if (cdp.errors.length) throw new Error("console errors: " + cdp.errors.join(" | "));
        console.log("[OK] city: 退出提案 / 普通分屏 / 单视图 回归（observation + 无跨层复用）");
      }
    } catch (error) {
      failed = true;
      console.error("[FAIL] city proposal compare as-built: " + error.message);
    }

    // ---- narrow desktop layout --------------------------------------------
    try {
      for (const width of [1024, 768]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width, height: 800, deviceScaleFactor: 1, mobile: false,
        });
        await cdp.send("Page.navigate", { url: cityUrl(BASE + "/city.html?mode=integrated") });
        await cdp.waitFor("document.querySelectorAll('#svg-main .feat-shape').length > 10");
        const base = await cdp.eval("document.getElementById('viewport').clientWidth");
        await cdp.eval("document.getElementById('btn-map-only').click()");
        await sleep(80);
        const wide = await cdp.eval("document.getElementById('viewport').clientWidth");
        await cdp.eval("document.getElementById('btn-map-only').click()");
        const bar = await cdp.eval("(()=>{const b=document.querySelector('.commandbar');return {client:b.clientWidth,scroll:b.scrollWidth};})()");
        const overflow = await cdp.eval("document.documentElement.scrollWidth <= window.innerWidth + 1");
        console.log(`[INFO] city ${width}px: map ${base}px -> map-only ${wide}px; commandbar ${bar.client}/${bar.scroll}`);
        if (!(wide > base + 150 && wide >= width - 30)) {
          throw new Error(`map-only width ${wide} did not use the ${width}px window`);
        }
        if (!overflow) throw new Error("page scrolls horizontally at " + width);
      }
      await cdp.send("Emulation.clearDeviceMetricsOverride");
    } catch (error) {
      failed = true;
      console.error("[FAIL] city split-screen widths: " + error.message);
      await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    }

    // ---- shoreline <-> linked road ---------------------------------------
    if (shoreSample && shoreRoad) {
      try {
        await cdp.send("Page.navigate", { url: cityUrl(BASE + "/city.html?mode=traffic") });
        // 岸线是按需图层：默认不画，只有带 ?shore= 或点「堤岸」才叠加。
        await cdp.waitFor("document.querySelectorAll('#svg-main .shore-group').length === 0");
        await cdp.eval("localStorage.clear()");
        await cdp.send("Page.navigate", {
          url: cityUrl(BASE + "/city.html?mode=traffic&phase=2&shore=" + encodeURIComponent(shoreSample.id)),
        });
        await cdp.waitFor("document.getElementById('sf-name')?.value === " + JSON.stringify(shoreSample.name));
        await cdp.eval("document.getElementById('btn-goto-road').click()");
        await cdp.waitFor("document.getElementById('f-name')?.value === " + JSON.stringify(shoreRoad.name));
        await cdp.eval("document.getElementById('btn-goto-shore').click()");
        await cdp.waitFor("document.getElementById('sf-name')?.value === " + JSON.stringify(shoreSample.name));
        console.log("[OK] city: shore <-> linked road selection");
      } catch (error) {
        failed = true;
        console.error("[FAIL] city shore/road scenario: " + error.message);
      }
    }

    // ---- port shoreline switches to ecological restoration in P4 ---------
    try {
      await cdp.send("Page.navigate", { url: cityUrl(BASE + "/city.html?mode=traffic&phase=3&shore=SH_S2_NW_PORT") });
      await cdp.waitFor(`!!document.querySelector('[data-shore-id="SH_S2_NW_PORT"]')`);
      await cdp.eval(`document.querySelector('#phase-group button[data-phase="4"]').click()`);
      await cdp.waitFor(`!document.querySelector('[data-shore-id="SH_S2_NW_PORT"]') &&
        !!document.querySelector('[data-shore-id="SH_S2_NW_RESTORE"]')`);
      console.log("[OK] city: Westport P4 shoreline restoration");
    } catch (error) {
      failed = true;
      console.error("[FAIL] city shoreline restoration: " + error.message);
    }

    // ---- drafts / proposals / quota / stale / invalid import -------------
    const draftRoad = freightRoad || trafficData.features.find((feature) => feature.type === "polyline");
    if (draftRoad) {
      const trafficUrl = cityUrl(BASE + "/city.html?mode=traffic&phase=5&sel=" + encodeURIComponent(draftRoad.id));
      const scenario = async () => {
        await cdp.eval("localStorage.clear()");
        await cdp.send("Page.navigate", { url: trafficUrl });
        await cdp.waitFor("document.getElementById('f-name')?.value === " + JSON.stringify(draftRoad.name));
        const crossPage = await cdp.eval("document.getElementById('phase-hud').textContent.includes('P5')");
        if (!crossPage) throw new Error("selection did not keep P5/road");

        await cdp.eval(`(() => {
          const el = document.getElementById('f-name');
          el.value = 'SMOKE_DRAFT';
          el.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await cdp.waitFor("document.getElementById('save-status').textContent.includes('草稿已暂存')");
        await cdp.send("Page.navigate", { url: trafficUrl });
        await cdp.waitFor("document.getElementById('f-name')?.value === 'SMOKE_DRAFT'");
        const restored = await cdp.eval("document.getElementById('save-status').textContent.includes('已恢复本地草稿')");
        if (!restored) throw new Error("draft was not restored after refresh");

        await cdp.eval("document.getElementById('btn-export-proposal-traffic').click()");
        const proposalPath = await waitForFile(downloadDir, "proposal-traffic-");
        const proposal = JSON.parse(readFileSync(proposalPath, "utf8"));
        if (!Array.isArray(proposal.operations) || !proposal.operations.length) {
          throw new Error("exported proposal has no operations");
        }
        if (proposal.baseContentHash !== manifest.contentHash) {
          throw new Error("exported proposal baseContentHash is wrong");
        }

        await cdp.eval(`(() => {
          window.__origSetItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (String(key).startsWith('cs2_draft_v2:')) {
              throw new DOMException('quota', 'QuotaExceededError');
            }
            return window.__origSetItem.call(this, key, value);
          };
        })()`);
        await cdp.eval(`(() => {
          const el = document.getElementById('f-name');
          el.value = 'QUOTA_DRAFT';
          el.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await cdp.waitFor("document.getElementById('save-status').textContent.includes('写入失败')");
        const quotaTitle = await cdp.eval("document.getElementById('save-status').title.includes('配额')");
        if (!quotaTitle) throw new Error("quota error was not surfaced");
        await cdp.eval("Storage.prototype.setItem = window.__origSetItem");

        await cdp.eval("window.confirm = () => true; document.getElementById('btn-reset-traffic').click()");
        await cdp.waitFor("document.getElementById('save-status').textContent.includes('已恢复定稿')");

        await cdp.eval(`localStorage.setItem("cs2_draft_v2:traffic", JSON.stringify({
          page: "traffic",
          baseContentHash: "stale-hash",
          savedAt: new Date().toISOString(),
          data: { features: [] }
        }))`);
        await cdp.send("Page.navigate", { url: trafficUrl });
        await cdp.waitFor("document.getElementById('save-status').textContent.includes('旧版本')");
        const staleVisible = await cdp.eval("!document.getElementById('btn-export-stale-traffic').hidden");
        if (!staleVisible) throw new Error("stale draft export button is hidden");
        const staleProposalDisabled = await cdp.eval("document.getElementById('btn-export-proposal-traffic').disabled");
        if (!staleProposalDisabled) throw new Error("stale draft should disable proposal export");

        await cdp.eval(`localStorage.removeItem("cs2_draft_v2:traffic")`);
        await cdp.send("Page.navigate", { url: trafficUrl });
        await cdp.waitFor("document.getElementById('f-name')?.value === " + JSON.stringify(draftRoad.name));
        await cdp.eval(`(() => {
          const dt = new DataTransfer();
          dt.items.add(new File(['{"features":[]}'], 'bad.json', { type: 'application/json' }));
          const input = document.getElementById('file-input-traffic');
          Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
          input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await cdp.waitFor("document.getElementById('save-status').textContent.includes('导入失败')");
        const preserved = await cdp.eval(
          "document.getElementById('count-readout').textContent.includes('" + expectedTrafficCount + "') && " +
          "document.getElementById('f-name').value === " + JSON.stringify(draftRoad.name)
        );
        if (!preserved) throw new Error("invalid import replaced the draft");
        return true;
      };
      try {
        await scenario();
        console.log("[OK] city: selection carry-over / draft refresh / proposal / quota / stale / invalid import");
      } catch (error) {
        failed = true;
        console.error("[FAIL] city scenario: " + error.message);
      }
    }

    // ---- view PNG / PDF ---------------------------------------------------
    try {
      await cdp.eval("document.getElementById('btn-export-view').click()");
      await cdp.waitFor("document.getElementById('save-status').textContent.includes('已导出 PNG')");
      const pngPath = await waitForFile(downloadDir, "xuantong-traffic-view.png", 45000);
      const png = readFileSync(pngPath);
      if (png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
        throw new Error("view PNG signature is invalid");
      }
      await cdp.eval("document.getElementById('btn-export-pdf').click()");
      await cdp.waitFor("document.getElementById('save-status').textContent.includes('已导出 PDF')", 45000);
      const pdfPath = await waitForFile(downloadDir, "xuantong-traffic-view.pdf", 45000);
      const pdf = readFileSync(pdfPath);
      if (pdf.subarray(0, 4).toString("ascii") !== "%PDF") {
        throw new Error("view PDF signature is invalid");
      }
      console.log("[OK] city: view PNG/PDF exports are readable");
    } catch (error) {
      failed = true;
      console.error("[FAIL] city export scenario: " + error.message);
    }

    // ---- zoning proposal path uses the zoning dataset --------------------
    try {
      await cdp.eval("localStorage.clear()");
      await cdp.send("Page.navigate", { url: cityUrl(BASE + "/city.html?mode=zoning&phase=5&kind=fac&sel=FAC_S6_HUB") });
      await cdp.waitFor("document.getElementById('zf-name')?.value === '宣彤东站'");
      await cdp.eval(`(() => {
        const el = document.getElementById('zf-short');
        el.value = '东站';
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await cdp.waitFor("document.getElementById('save-status-zoning').textContent.includes('草稿已暂存')");
      await cdp.eval("document.getElementById('btn-export-proposal-zoning').click()");
      const proposalPath = await waitForFile(downloadDir, "proposal-zoning-");
      const proposal = JSON.parse(readFileSync(proposalPath, "utf8"));
      if (!proposal.operations.every((op) => op.dataset === "zoning")) {
        throw new Error("zoning proposal contains non-zoning operations");
      }
      await cdp.eval("window.confirm = () => true; document.getElementById('btn-reset-zoning').click()");
      await cdp.waitFor("document.getElementById('save-status-zoning').textContent.includes('已恢复定稿')");
      console.log("[OK] city: zoning draft / proposal / reset stay on the zoning dataset");
    } catch (error) {
      failed = true;
      console.error("[FAIL] city zoning proposal scenario: " + error.message);
    }

    await cdp.send("Browser.close").catch(() => {});
  } catch (error) {
    failed = true;
    console.error("[FAIL] smoke test: " + error.message);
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

  if (failed) process.exit(1);
  console.log("[OK] workbench smoke test passed");
}

main();