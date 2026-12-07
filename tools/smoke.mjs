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
import { existsSync, readFileSync } from "node:fs";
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

    const manifest = JSON.parse(readFileSync(join(process.cwd(), "manifest.json"), "utf8"));
    const expectedTrafficCount = String(manifest.counts?.trafficFeatures ?? 277);
    const expectedFacilityCount = String(manifest.counts?.zoningFacilities ?? 26);

    const pages = [
      {
        name: "index",
        url: BASE + "/",
        ready: "document.querySelectorAll('#svg-main polygon').length > 3",
        checks: [
          ["map loaded", "document.getElementById('img-master').naturalWidth === 1600"],
          ["phase tips", "document.getElementById('phase-tips').innerText.length > 0"],
          ["phase axis", "document.querySelectorAll('#phase-group button[data-phase]').length === 5"],
          ["no contract warnings", "!document.getElementById('contract-warning')"],
          ["P1 phase switch", "(document.querySelector('#phase-group button[data-phase=\\\"1\\\"]')?.click(), true)"],
          ["P1 title", "document.getElementById('phase-title').innerText.includes('P1')"],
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
          ["no contract warnings", "!document.getElementById('contract-warning')"],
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
          ["P1 switch", "(document.querySelector('#phase-group button[data-phase=\\\"1\\\"]')?.click(), true)"],
          ["P1 count", "document.getElementById('count-readout').innerText.includes('11')"],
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
