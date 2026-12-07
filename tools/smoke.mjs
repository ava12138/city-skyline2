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
import { tmpdir } from "node:os";
import { join } from "node:path";

const APP_PORT = 5760;
const CDP_PORT = 9333;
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
    const downloadDir = join(tmpdir(), "xuantong-smoke-downloads-" + Date.now());
    mkdirSync(downloadDir, { recursive: true });
    try {
      await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir });
    } catch (error) {
      console.warn("[WARN] download behavior unavailable: " + error.message);
    }

    const manifest = JSON.parse(readFileSync(join(process.cwd(), "manifest.json"), "utf8"));
    const expectedTrafficCount = String(manifest.counts?.trafficFeatures ?? 470);
    const expectedFacilityCount = String(manifest.counts?.zoningFacilities ?? 145);
    const zoning = readZoning();
    const trafficData = JSON.parse(readFileSync(join(process.cwd(), "content", "traffic.json"), "utf8"));
    const zonePalette = JSON.parse(readFileSync(join(process.cwd(), "src", "shared", "zone-palette.json"), "utf8")).zones;
    const trafficPaletteFile = JSON.parse(readFileSync(join(process.cwd(), "src", "shared", "traffic-palette.json"), "utf8"));
    const trafficPalette = trafficPaletteFile.subtypes;
    const metroLinePalette = trafficPaletteFile.metroLines;
    const freightFacility = zoning.facilities.find((facility) => facility.id === "FAC_S9_FREIGHT");
    const freightRoad = freightFacility && trafficData.features.find((feature) => feature.id === freightFacility.accessRef);
    const shoreSample = (trafficData.shorelines || []).find((shore) => shore.id === "SH_S2_CBD_QUAY");
    const shoreRoad = shoreSample && trafficData.features.find((feature) => feature.id === shoreSample.linkedRoadId);

    const activeBlocks = (phase) =>
      zoning.blocks.filter((block) => block.phase <= phase && phase < (block.retirePhase ?? 6)).length;
    const activeFacilities = (phase) =>
      zoning.facilities.filter((facility) => facility.phase <= phase && phase < (facility.retirePhase ?? 6)).length;

    const selectPhase = (phase, blockCount) => `(() => {
      const button = document.querySelector('#phase-group button[data-phase="${phase}"]');
      if (!button || button.disabled) return true;
      button.click();
      return document.getElementById('phase-hud').textContent.includes('P${phase} ') &&
        document.querySelectorAll('#svg-main polygon[data-zone-id]').length === ${blockCount};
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
        name: "city-default",
        url: BASE + "/city.html?phase=5",
        ready: "document.querySelectorAll('#svg-main *').length > 100",
        checks: [
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["defaults to 综合 mode", "document.querySelector('.app').dataset.mode === 'integrated'"],
          ["工程视图 selector is grouped into 全景 / 阶段 / 分区", `(() => {
            const groups = [...document.querySelectorAll('#view-select optgroup')];
            const labels = groups.map(g => g.label);
            const ids = [...document.querySelectorAll('#view-select option')].map(o => o.value);
            return groups.length === 3 && labels[0].includes('全景') && labels[1].includes('阶段') &&
              labels[2].includes('分区') && ids.length >= 15 &&
              ids.every(id => /^(all|p\\d|s[0-9a-z]+)$/.test(id));
          })()`],
          ["left rail starts with the common cards", `(() => {
            const titles = [...document.querySelectorAll('.rail-left .card-title')].map(t => t.textContent.trim());
            const order = ['快速定位', '阶段对比', '综合筛选', '图层', '交通编辑', '用地编辑'];
            const indexes = order.map(name => titles.findIndex(t => t.startsWith(name)));
            return indexes.every((v, i) => v >= 0 && (i === 0 || v > indexes[i - 1]));
          })()`],
          ["five 综合筛选 presets", "document.querySelectorAll('#filter-chips button').length === 5 && document.querySelector('#filter-chips button.active')?.textContent === '全部'"],
          ["layer groups are checkboxes in every mode", "document.querySelectorAll('[data-layer]').length >= 6 && !!document.getElementById('chk-layer-sites')"],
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
            const blocks = document.querySelectorAll('#svg-main polygon[data-zone-id]').length;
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
              document.querySelectorAll('#svg-main polygon[data-zone-id]').length === ${activeBlocks(5)};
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
        url: BASE + "/city.html?mode=traffic&phase=5",
        ready: "document.querySelectorAll('#svg-main .layer-traffic .feat-shape').length > 10",
        checks: [
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["mode is traffic", "document.querySelector('.app').dataset.mode === 'traffic'"],
          ["feature count", `document.getElementById('count-readout').textContent.includes('${expectedTrafficCount} / ${expectedTrafficCount}')`],
          ["phase axis", "document.querySelectorAll('#phase-group button[data-phase]').length === 5"],
          ["工程视图 selector covers the unified list", "document.querySelectorAll('#view-select option').length >= 15"],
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
          ["full polylines", "document.querySelectorAll('#svg-main polyline').length > 100"],
          ["shorelines drawn", "document.querySelectorAll('#svg-main .shore-group').length > 5"],
          ["All traffic presentation colors match", `(() => {
            const palette = ${JSON.stringify(trafficPalette)};
            const metro = ${JSON.stringify(metroLinePalette)};
            return [...document.querySelectorAll('#svg-main .layer-traffic polyline[data-sub-type]')]
              .every(line => {
                const stroke = line.getAttribute('stroke');
                if (line.dataset.subType === 'transit_metro') {
                  return stroke === (metro[line.dataset.metroLine] || palette.transit_metro);
                }
                return stroke === palette[line.dataset.subType];
              });
          })()`],
          ["Metro lines use distinct colors", `(() => {
            const lines = [...document.querySelectorAll('.layer-traffic polyline[data-sub-type="transit_metro"]:not([data-metro-line="INFRA"])')];
            const colors = new Set(lines.map(line => line.getAttribute('stroke')));
            const chips = document.querySelectorAll('#metro-line-chips .metro-line-chip');
            return lines.length >= 5 && colors.size === 4 && chips.length === 4;
          })()`],
          ["Metro selection keeps its line color", `(() => {
            const chip = document.querySelector('#metro-line-chips button[data-line="M1"]');
            if (!chip) return false;
            chip.click();
            return document.querySelector('polyline[data-feature-id="TR_M1"]')?.getAttribute('stroke') === '#22c55e';
          })()`],
          ["layout collapse / map-only", layoutCheck],
          ["gallery opens", "(document.getElementById('btn-ic-gallery').click(), document.getElementById('ic-modal-backdrop').style.display === 'flex')"],
          ["gallery image", "(async()=>{await new Promise(r=>setTimeout(r,400));return document.getElementById('modal-ic-img').naturalWidth>0;})()"],
          ["gallery closes", "(document.getElementById('btn-close-modal').click(), document.getElementById('ic-modal-backdrop').style.display !== 'flex')"],
        ],
      },
      {
        name: "city-zoning",
        url: BASE + "/city.html?mode=zoning",
        ready: "document.querySelectorAll('#svg-main polygon[data-zone-id]').length > 10",
        checks: [
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["mode is zoning", "document.querySelector('.app').dataset.mode === 'zoning'"],
          ["blocks at P5", `document.querySelectorAll('#svg-main polygon[data-zone-id]').length === ${activeBlocks(5)}`],
          ["facility pins at P5", `document.querySelectorAll('#svg-main .fac-pin').length === ${activeFacilities(5)}`],
          ["traffic cards hidden", `(() => {
            const cards = [...document.querySelectorAll('[data-modes]')];
            return cards.filter(el => (el.dataset.modes || '').split(' ').includes('traffic'))
              .every(el => getComputedStyle(el).display === 'none');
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
            return [...document.querySelectorAll('#svg-main polygon[data-zone-type]')]
              .every(block => block.getAttribute('fill') === palette[block.dataset.zoneType]);
          })()`],
          ["land-use structure bar", "document.querySelectorAll('#landuse-bar span').length >= 3 && document.querySelectorAll('#landuse-legend .landuse-row').length >= 3"],
          ["Roads drawn as context, shorelines off", "(() => { const layer = document.querySelector('#svg-main .layer-traffic'); return layer && layer.querySelectorAll('.feat-shape').length > 10 && document.querySelectorAll('#svg-main .shore-group').length === 0 && layer.style.pointerEvents === 'none'; })()"],
          ["District view opens the matching phase", `(() => {
            const p4 = document.querySelector('#phase-group button[data-phase="4"]');
            const select = document.getElementById('view-select');
            if (!p4 || p4.disabled || !select) return true;
            document.querySelector('#phase-group button[data-phase="1"]').click();
            select.value = 's6';
            select.dispatchEvent(new Event('change'));
            return document.getElementById('phase-hud').textContent.includes('P4 ') &&
              document.getElementById('view-readout').textContent === 'S6 东峡';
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
            return visibleBefore && !plant() && !document.querySelector('[data-zone-id="ZB_P2_NW_HVY_N"]') &&
              Boolean(document.querySelector('[data-zone-id^="ZB_S2_NWC_RESTORE_"]'));
          })()`],
        ],
      },
      {
        name: "city-integrated",
        url: BASE + "/city.html?mode=integrated&phase=5",
        ready: "document.querySelectorAll('#svg-main polygon[data-zone-id]').length > 10",
        checks: [
          ["mode is integrated", "document.querySelector('.app').dataset.mode === 'integrated'"],
          ["blocks + roads + rail + sites together", `(() => {
            const svg = document.getElementById('svg-main');
            return svg.querySelectorAll('polygon[data-zone-id]').length > 100 &&
              svg.querySelectorAll('.layer-traffic polyline[data-sub-type^="road_"]').length > 20 &&
              svg.querySelectorAll('.layer-traffic polyline[data-sub-type^="rail_"]').length > 3 &&
              svg.querySelectorAll('.fac-pin').length > 100;
          })()`],
          ["Layer order: blocks below roads below sites", `(() => {
            const svg = document.getElementById('svg-main');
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
            const block = document.querySelector('#svg-main polygon[data-zone-id]');
            block.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
            const zoningForm = document.getElementById('z-insp-form').style.display !== 'none';
            const trafficForm = document.getElementById('insp-form').style.display !== 'none';
            return zoningForm && !trafficForm;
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
              document.querySelectorAll('#svg-main .layer-traffic polyline[data-sub-type^="rail_"]').length > 0;
          })()`],
          ["Single label solver leaves no overlapping labels", `(() => {
            document.getElementById('btn-clear-sel').click();
            const boxes = [...document.querySelectorAll('#svg-main text')].map(t => {
              const b = t.getBBox();
              return { x0: b.x, y0: b.y, x1: b.x + b.width, y1: b.y + b.height };
            });
            for (let i = 0; i < boxes.length; i++) {
              for (let j = i + 1; j < boxes.length; j++) {
                const a = boxes[i], b = boxes[j];
                if (!(a.x1 <= b.x0 || a.x0 >= b.x1 || a.y1 <= b.y0 || a.y0 >= b.y1)) return false;
              }
            }
            return boxes.length > 10;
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
            const labels = [...svg.querySelectorAll('text.feat-label')];
            const keys = new Set(labels.map(t => t.getAttribute('x') + ':' + t.getAttribute('y')));
            return labels.length > 10 && keys.size === labels.length &&
              svg.querySelectorAll('g.label-layer').length === 0;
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

    // ---- narrow desktop layout --------------------------------------------
    try {
      for (const width of [1024, 768]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width, height: 800, deviceScaleFactor: 1, mobile: false,
        });
        await cdp.send("Page.navigate", { url: BASE + "/city.html?mode=integrated" });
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
        await cdp.send("Page.navigate", { url: BASE + "/city.html?mode=traffic" });
        await cdp.waitFor("document.querySelectorAll('#svg-main .shore-group').length > 5");
        await cdp.eval("localStorage.clear()");
        await cdp.send("Page.navigate", {
          url: BASE + "/city.html?mode=traffic&phase=2&shore=" + encodeURIComponent(shoreSample.id),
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

    // ---- drafts / proposals / quota / stale / invalid import -------------
    const draftRoad = freightRoad || trafficData.features.find((feature) => feature.type === "polyline");
    if (draftRoad) {
      const trafficUrl = BASE + "/city.html?mode=traffic&phase=5&sel=" + encodeURIComponent(draftRoad.id);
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
      await cdp.send("Page.navigate", { url: BASE + "/city.html?mode=zoning&phase=5&kind=fac&sel=FAC_S6_HUB" });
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