#!/usr/bin/env node
/* Headless tests for draft status, proposal diff and import validation. */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

function loadTs(file, stubs = {}) {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "shared", file), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  const req = (id) => (id in stubs ? stubs[id] : require(id));
  new Function("exports", "module", "require", output)(mod.exports, mod, req);
  return mod.exports;
}

class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
  clear() { this.map.clear(); }
}

function readContent(name) {
  const root = path.join(__dirname, "..", "content");
  const value = JSON.parse(fs.readFileSync(path.join(root, name + ".json"), "utf8"));
  if (name === "zoning") {
    for (const collection of ["blocks", "facilities"]) {
      const shard = path.join(root, `zoning.${collection}.json`);
      if (fs.existsSync(shard)) value[collection] = JSON.parse(fs.readFileSync(shard, "utf8"));
    }
  }
  return value;
}

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push(`[OK] ${name}`);
  } catch (error) {
    checks.push(`[FAIL] ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message || "assertion failed");
}

global.localStorage = new MemoryStorage();
const storage = loadTs("storage.ts");

check("draft: save then load fresh", () => {
  const saved = storage.saveDraft("traffic", { features: [{ id: "A" }] }, "hash-1");
  assert(saved.ok, saved.error);
  const loaded = storage.loadDraft("traffic", "hash-1");
  assert(loaded.status === "fresh", loaded.status);
  assert(loaded.data.features[0].id === "A", "draft data");
});

check("draft: compact patch restores edits", () => {
  const facilities = Array.from({ length: 40 }, (_, i) => ({ id: `F${i}`, name: `Facility ${i}`, phase: 1 }));
  const base = { blocks: [{ id: "B1", name: "old", phase: 1 }], facilities };
  const next = { blocks: [{ id: "B1", name: "new", phase: 1 }, { id: "B2", name: "add", phase: 2 }], facilities };
  const saved = storage.saveDraft("zoning", next, "hash-patch", base);
  assert(saved.ok, saved.error);
  const loaded = storage.loadDraft("zoning", "hash-patch");
  assert(loaded.status === "fresh", loaded.status);
  assert(Array.isArray(loaded.operations) && loaded.operations.length === 2, "patch operations");
  const restored = storage.applyDraftOperations(base, loaded.operations);
  assert(restored.blocks.length === 2, "restored blocks");
  assert(restored.blocks[0].name === "new", "restored update");
  assert(restored.blocks[1].id === "B2", "restored add");
});

check("draft: stale base still returns data", () => {
  const loaded = storage.loadDraft("traffic", "hash-2");
  assert(loaded.status === "stale", loaded.status);
  assert(loaded.data.features[0].id === "A", "stale data retained");
});

check("draft: quota failure is reported", () => {
  const original = global.localStorage.setItem;
  global.localStorage.setItem = () => {
    const error = new Error("quota");
    error.name = "QuotaExceededError";
    throw error;
  };
  const saved = storage.saveDraft("traffic", { features: [] }, "hash-1");
  global.localStorage.setItem = original;
  assert(!saved.ok, "should fail");
  assert(saved.error.includes("配额"), saved.error);
});

check("draft: corrupt JSON is invalid", () => {
  global.localStorage.setItem("cs2_draft_v2:zoning", "{bad");
  const loaded = storage.loadDraft("zoning", "hash");
  assert(loaded.status === "invalid", loaded.status);
});

const proposal = loadTs("proposal.ts", { "./dom": { downloadJSON() {} } });
const base = {
  features: [
    { id: "A", name: "a", phase: 1 },
    { id: "C", name: "c", phase: 3 },
  ],
  shorelines: [],
};
const current = {
  features: [
    { id: "A", name: "a2", phase: 1 },
    { id: "B", name: "b", phase: 2 },
  ],
  shorelines: [],
};
check("proposal: add/update/remove operations", () => {
  const result = proposal.buildProposal("traffic", base, current, "hash", "build");
  assert(result.proposal, "proposal expected");
  assert(result.proposal.summary.add === 1, "add");
  assert(result.proposal.summary.update === 1, "update");
  assert(result.proposal.summary.remove === 1, "remove");
  assert(result.proposal.baseContentHash === "hash", "base hash");
  const update = result.proposal.operations.find((op) => op.op === "update");
  assert(update.fields.name === "a2", "update field");
});

check("proposal: no changes returns null", () => {
  const result = proposal.buildProposal("traffic", base, JSON.parse(JSON.stringify(base)), "hash", "build");
  assert(result.proposal === null, "no proposal");
});

const validate = loadTs("importValidate.ts");
check("import: traffic rejects missing phases", () => {
  const result = validate.validateTrafficImport({ meta: {}, features: [], subTypes: [], categories: [] }, {});
  assert(!result.ok, "should reject");
});
check("import: traffic accepts a minimal valid dataset", () => {
  const value = {
    meta: {},
    phases: [{ id: 1 }],
    subTypes: [{ id: "road_local" }],
    categories: [{ id: "road" }],
    features: [{
      id: "R1", name: "Road", type: "polyline", phase: 1,
      subType: "road_local", coords: [[0, 0], [1, 1]],
    }],
    shoreClasses: {},
    shorelines: [],
  };
  const result = validate.validateTrafficImport(value, {});
  assert(result.ok, result.errors.join("; "));
});
check("import: current traffic content passes", () => {
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "content", "traffic.json"), "utf8"));
  const result = validate.validateTrafficImport(data, data);
  assert(result.ok, result.errors.join("; "));
});
check("import: current zoning content passes", () => {
  const data = readContent("zoning");
  const result = validate.validateZoningImport(data, data);
  assert(result.ok, result.errors.join("; "));
});
check("import: zoning rejects polygon with <3 points", () => {
  const value = {
    meta: {}, phases: [{ id: 1 }],
    zoneTypes: [{ id: "z1" }], facilityLayers: [{ id: "f1" }],
    blocks: [{ id: "B1", name: "Block", zoneType: "z1", phase: 1, coords: [[0, 0], [1, 1]] }],
    facilities: [],
  };
  const result = validate.validateZoningImport(value, {});
  assert(!result.ok, "should reject");
});


const exportModule = loadTs("export.ts");
check("export: editing chrome is stripped before rasterization", () => {
  let removed = 0;
  const fakeRoot = {
    querySelectorAll: () => [
      { remove: () => { removed += 1; } },
      { remove: () => { removed += 1; } },
      { remove: () => { removed += 1; } },
    ],
  };
  exportModule.stripExportChrome(fakeRoot);
  assert(removed === 3, "expected three editor nodes removed");
});

const cameraModule = loadTs("camera.ts");
check("camera: resize preserves map center and zoom", () => {
  const viewport = { clientWidth: 800, clientHeight: 600 };
  const stage = { style: {} };
  const camera = new cameraModule.Camera(viewport, stage, { size: 1600, minZoom: 0.2, maxZoom: 4 });
  camera.focusBox(400, 400, 800, 800);
  const before = {
    zoom: camera.zoom,
    x: (800 / 2 - camera.panX) / camera.zoom,
    y: (600 / 2 - camera.panY) / camera.zoom,
  };
  viewport.clientWidth = 1200;
  camera.resize();
  const after = {
    zoom: camera.zoom,
    x: (1200 / 2 - camera.panX) / camera.zoom,
    y: (600 / 2 - camera.panY) / camera.zoom,
  };
  assert(Math.abs(after.zoom - before.zoom) < 1e-9, "zoom changed");
  assert(Math.abs(after.x - before.x) < 1e-6, "center x changed");
  assert(Math.abs(after.y - before.y) < 1e-6, "center y changed");
});

for (const line of checks) console.log(line);
