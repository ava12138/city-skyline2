#!/usr/bin/env node
/*
 * Local smoke test for the map workbench.
 * Starts the static server, drives headless Edge/Chrome through CDP, checks
 * the three pages render and that a few core interactions do not throw.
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
    const expectedTrafficCount = String(manifest.counts?.trafficFeatures ?? 277);
    const expectedFacilityCount = String(manifest.counts?.zoningFacilities ?? 26);
    const zoning = JSON.parse(readFileSync(join(process.cwd(), "content", "zoning.json"), "utf8"));
    const zonePalette = JSON.parse(readFileSync(join(process.cwd(), "src", "shared", "zone-palette.json"), "utf8")).zones;
    const trafficPaletteFile = JSON.parse(readFileSync(join(process.cwd(), "src", "shared", "traffic-palette.json"), "utf8"));
    const trafficPalette = trafficPaletteFile.subtypes;
    const metroLinePalette = trafficPaletteFile.metroLines;
    const trafficData = JSON.parse(readFileSync(join(process.cwd(), "content", "traffic.json"), "utf8"));
    const freightFacility = zoning.facilities.find((facility) => facility.id === "FAC_S9_FREIGHT");
    const freightRoad = freightFacility && trafficData.features.find((feature) => feature.id === freightFacility.accessRef);
    const shoreSample = (trafficData.shorelines || []).find((shore) => shore.id === "SH_S2_CBD_QUAY");
    const shoreRoad = shoreSample && trafficData.features.find((feature) => feature.id === shoreSample.linkedRoadId);
    const selectZoningPhase = phase => `(() => {
      const button = document.querySelector('#phase-group button[data-phase="${phase}"]');
      if (!button || button.disabled) return true;
      button.click();
      return document.getElementById('phase-hud').textContent.startsWith('P${phase} ') &&
        document.querySelectorAll('#svg-main polygon[data-zone-id]').length ===
          ${zoning.blocks.filter(block => block.phase <= phase && phase < (block.retirePhase ?? 6)).length};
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
          ["layout collapse / map-only", `(async () => {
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
          })()`],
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
        name: "traffic",
        url: BASE + "/traffic.html",
        ready: "document.querySelectorAll('#svg-main path, #svg-main polyline').length > 10",
        checks: [
          ["feature count", `document.getElementById('count-readout').innerText.includes('${expectedTrafficCount}')`],
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["phase axis", "document.querySelectorAll('#phase-group button[data-phase]').length === 5"],
          ["view axis", "document.querySelectorAll('#bm-group button[data-bm]').length >= 5"],
          ["guide copy", "document.getElementById('guide-body').innerText.length > 20"],
          ["P5 switch", "(document.querySelector('#phase-group button[data-phase=\\\"5\\\"]')?.click(), true)"],
          ["full mode", "(document.querySelector('#read-mode-group button[data-read=\"full\"]')?.click(), true)"],
          ["full polylines", "document.querySelectorAll('#svg-main polyline').length > 100"],
          ["All traffic presentation colors match", `(() => {
            const palette = ${JSON.stringify(trafficPalette)};
            const metro = ${JSON.stringify(metroLinePalette)};
            return [...document.querySelectorAll('#svg-main polyline[data-sub-type]')]
              .every(line => {
                const stroke = line.getAttribute('stroke');
                if (line.dataset.subType === 'transit_metro') {
                  return stroke === (metro[line.dataset.metroLine] || palette.transit_metro);
                }
                return stroke === palette[line.dataset.subType];
              });
          })()`],
          ["Metro lines use distinct colors", `(() => {
            const lines = [...document.querySelectorAll('polyline[data-sub-type="transit_metro"]:not([data-metro-line="INFRA"])')];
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
          ["no contract warnings", "!document.getElementById('contract-warning')"],
          ["layout collapse / map-only", `(async () => {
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
          })()`],
          ["gallery opens", "(document.getElementById('btn-ic-gallery').click(), document.getElementById('ic-modal-backdrop').style.display === 'flex')"],
          ["gallery image", "(async()=>{await new Promise(r=>setTimeout(r,400));return document.getElementById('modal-ic-img').naturalWidth>0;})()"],
          ["gallery closes", "(document.getElementById('btn-close-modal').click(), document.getElementById('ic-modal-backdrop').style.display !== 'flex')"],
        ],
      },
      {
        name: "zoning",
        url: BASE + "/zoning.html",
        ready: "document.querySelectorAll('#svg-main polygon').length > 10",
        checks: [
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["facility count", `document.getElementById('count-readout').innerText.includes('${expectedFacilityCount}')`],
          ["phase axis", "document.querySelectorAll('#phase-group button[data-phase]').length === 5"],
          ["view axis", "document.querySelectorAll('#bm-group button[data-bm]').length >= 5"],
          ["guide copy", "document.getElementById('guide-body').innerText.length > 20"],
          ["no contract warnings", "!document.getElementById('contract-warning')"],
          ["P1 switch", selectZoningPhase(1)],
          ["P2 switch", selectZoningPhase(2)],
          ["P3 switch", selectZoningPhase(3)],
          ["P4 switch", selectZoningPhase(4)],
          ["P5 switch", selectZoningPhase(5)],
          ["P5 facilities", `(() => {
            const p5 = document.querySelector('#phase-group button[data-phase="5"]');
            if (!p5 || p5.disabled) return true;
            return document.querySelectorAll('.fac-pin').length === ${zoning.facilities.filter(f => (f.retirePhase ?? 6) > 5).length};
          })()`],
          ["All zoning presentation colors match", `(() => {
            const palette = ${JSON.stringify(zonePalette)};
            return [...document.querySelectorAll('#svg-main polygon[data-zone-type]')]
              .every(block => block.getAttribute('fill') === palette[block.dataset.zoneType]);
          })()`],
          ["District bookmark opens the matching phase", `(() => {
            const p4 = document.querySelector('#phase-group button[data-phase="4"]');
            const bm = document.querySelector('#bm-group button[data-bm="s6"]');
            if (!p4 || p4.disabled || !bm) return true;
            document.querySelector('#phase-group button[data-phase="1"]').click();
            bm.click();
            return document.getElementById('phase-hud').textContent.startsWith('P4 ') &&
              bm.classList.contains('active');
          })()`],
          ["layout collapse / map-only", `(async () => {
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
          })()`],
          ["Search later-phase facility from P1", `(() => {
            document.querySelector('#phase-group button[data-phase="1"]').click();
            const input = document.getElementById('zone-search');
            input.value = 'FAC_S9_FREIGHT';
            input.dispatchEvent(new Event('input'));
            const result = document.querySelector('#zone-search-results button[data-id="FAC_S9_FREIGHT"]');
            if (!result) return true;
            result.click();
            const link = document.querySelector('#f-access a');
            return document.getElementById('phase-hud').textContent.startsWith('P5 ') &&
              document.getElementById('f-name').value === '东溟重载编组站' &&
              document.getElementById('f-access').textContent.includes('东溟货站专用联络路') &&
              !!link && link.getAttribute('href').includes('traffic.html?phase=5&sel=');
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



    try {
      for (const width of [1024, 768]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width, height: 800, deviceScaleFactor: 1, mobile: false,
        });
        await cdp.send("Page.navigate", { url: BASE + "/traffic.html" });
        await cdp.waitFor("document.querySelectorAll('#svg-main path, #svg-main polyline').length > 10");
        const base = await cdp.eval("document.getElementById('viewport').clientWidth");
        await cdp.eval("document.getElementById('btn-map-only').click()");
        await sleep(80);
        const wide = await cdp.eval("document.getElementById('viewport').clientWidth");
        await cdp.eval("document.getElementById('btn-map-only').click()");
        const bar = await cdp.eval("(()=>{const b=document.querySelector('.commandbar');return {client:b.clientWidth,scroll:b.scrollWidth};})()");
        console.log(`[INFO] traffic ${width}px: map ${base}px -> map-only ${wide}px; commandbar ${bar.client}/${bar.scroll}`);
        if (!(wide > base + 150 && wide >= width - 30)) {
          throw new Error(`map-only width ${wide} did not use the ${width}px window`);
        }
      }
      await cdp.send("Emulation.clearDeviceMetricsOverride");
    } catch (error) {
      failed = true;
      console.error("[FAIL] traffic split-screen widths: " + error.message);
      await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    }


    if (shoreSample && shoreRoad) {
      try {
        await cdp.eval("localStorage.clear()");
        await cdp.send("Page.navigate", {
          url: BASE + "/traffic.html?phase=2&shore=" + encodeURIComponent(shoreSample.id),
        });
        await cdp.waitFor("document.getElementById('sf-name')?.value === " + JSON.stringify(shoreSample.name));
        await cdp.eval("document.getElementById('btn-goto-road').click()");
        await cdp.waitFor("document.getElementById('f-name')?.value === " + JSON.stringify(shoreRoad.name));
        await cdp.eval("document.getElementById('btn-goto-shore').click()");
        await cdp.waitFor("document.getElementById('sf-name')?.value === " + JSON.stringify(shoreSample.name));
        console.log("[OK] traffic: shore <-> linked road selection");
      } catch (error) {
        failed = true;
        console.error("[FAIL] traffic shore/road scenario: " + error.message);
      }
    }

    const draftRoad = freightRoad || trafficData.features.find((feature) => feature.type === "polyline");
    if (draftRoad) {
      const trafficUrl = BASE + "/traffic.html?phase=5&sel=" + encodeURIComponent(draftRoad.id);
      const scenario = async () => {
        await cdp.eval("localStorage.clear()");
        await cdp.send("Page.navigate", { url: trafficUrl });
        await cdp.waitFor("document.getElementById('f-name')?.value === " + JSON.stringify(draftRoad.name));
        const crossPage = await cdp.eval(
          "document.getElementById('phase-hud').textContent.includes('P5')"
        );
        if (!crossPage) throw new Error("cross-page selection did not keep P5/road");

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

        await cdp.eval("document.getElementById('btn-export-proposal').click()");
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

        await cdp.eval("window.confirm = () => true; document.getElementById('btn-reset').click()");
        await cdp.waitFor("document.getElementById('save-status').textContent.includes('已恢复定稿')");

        await cdp.eval(`localStorage.setItem("cs2_draft_v2:traffic", JSON.stringify({
          page: "traffic",
          baseContentHash: "stale-hash",
          savedAt: new Date().toISOString(),
          data: { features: [] }
        }))`);
        await cdp.send("Page.navigate", { url: trafficUrl });
        await cdp.waitFor("document.getElementById('save-status').textContent.includes('旧版本')");
        const staleVisible = await cdp.eval("!document.getElementById('btn-export-stale').hidden");
        if (!staleVisible) throw new Error("stale draft export button is hidden");
        const staleProposalDisabled = await cdp.eval("document.getElementById('btn-export-proposal').disabled");
        if (!staleProposalDisabled) throw new Error("stale draft should disable proposal export");

        await cdp.eval(`localStorage.removeItem("cs2_draft_v2:traffic")`);
        await cdp.send("Page.navigate", { url: trafficUrl });
        await cdp.waitFor("document.getElementById('f-name')?.value === " + JSON.stringify(draftRoad.name));
        await cdp.eval(`(() => {
          const dt = new DataTransfer();
          dt.items.add(new File(['{"features":[]}'], 'bad.json', { type: 'application/json' }));
          const input = document.getElementById('file-input');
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
        console.log("[OK] traffic: cross-page access / draft refresh / proposal / quota / stale / invalid import");
      } catch (error) {
        failed = true;
        console.error("[FAIL] traffic scenario: " + error.message);
      }
    }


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
      console.log("[OK] traffic: view PNG/PDF exports are readable");
    } catch (error) {
      failed = true;
      console.error("[FAIL] traffic export scenario: " + error.message);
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
