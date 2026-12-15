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
  const viewport = {
    clientWidth: 800,
    clientHeight: 600,
    getBoundingClientRect() {
      return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
    },
  };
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

// ---- geometric picking (src/pages/city/pick.ts) ---------------------------
function loadCityTs(file, stubs = {}) {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "pages", "city", file), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  const req = (id) => (id in stubs ? stubs[id] : require(id));
  new Function("exports", "module", "require", output)(mod.exports, mod, req);
  return mod.exports;
}

const pick = loadCityTs("pick.ts");

function target(overrides) {
  return Object.assign(
    {
      kind: "feature",
      id: "X",
      name: "要素",
      phase: 1,
      shape: "line",
      coords: [[0, 0], [100, 0]],
      priority: pick.PICK_PRIORITY.arterial,
      selection: { kind: "feature", id: "X" },
      domAttr: "data-feature-id",
      domValue: "X",
    },
    overrides
  );
}

check("pick: 折线容差是 8 屏幕像素（8/zoom 地图单位）", () => {
  const line = target({ id: "RD", selection: { kind: "feature", id: "RD" } });
  const near = pick.collectCandidates([line], 50, 12, { zoom: 0.4 });
  const far = pick.collectCandidates([line], 50, 26, { zoom: 0.4 });
  assert(near.length === 1, "12 map px at 40% zoom is 4.8 screen px and must hit");
  assert(Math.abs(near[0].distancePx - 4.8) < 1e-6, "distancePx must be screen px");
  assert(far.length === 0, "26 map px at 40% zoom is 10.4 screen px and must miss");
});

check("pick: 同址先按优先级，再按距离", () => {
  const road = target({ id: "ROAD", priority: pick.PICK_PRIORITY.arterial, selection: { kind: "feature", id: "ROAD" } });
  const tram = target({
    id: "TRAM",
    subType: "transit_tram",
    coords: [[0, 3], [100, 3]],
    priority: pick.priorityOfSubType("transit_tram"),
    selection: { kind: "feature", id: "TRAM" },
  });
  const hits = pick.collectCandidates([road, tram], 50, 0, { zoom: 1 });
  assert(hits.length === 2, "both lines are inside 8 px");
  assert(hits[0].id === "TRAM" && hits[1].id === "ROAD", "电车压过主干道");
});

check("pick: 同一实体只出现一次（站点与它所在线路）", () => {
  const line = target({ id: "TR_M1", selection: { kind: "feature", id: "TR_M1" } });
  const station = target({
    id: "MS_KEY",
    shape: "point",
    coords: [[50, 0]],
    priority: pick.PICK_PRIORITY.metro,
    selection: { kind: "feature", id: "TR_M1" },
  });
  const hits = pick.collectCandidates([line, station], 50, 0, { zoom: 1 });
  assert(hits.length === 1, "same selection must be deduped");
});

check("pick: 点位要素 12px 容差，且压倒折线", () => {
  const site = target({
    id: "SITE",
    shape: "point",
    coords: [[50, 0]],
    priority: pick.PICK_PRIORITY.facility,
    selection: { kind: "facility", id: "SITE" },
  });
  const line = target({ id: "ROAD", selection: { kind: "feature", id: "ROAD" } });
  const hits = pick.collectCandidates([line, site], 50, 0, { zoom: 1 });
  assert(hits[0].id === "SITE", "设施标记优先");
  assert(pick.collectCandidates([site], 50, 11, { zoom: 1 }).length === 1, "11 px hits");
  assert(pick.collectCandidates([site], 50, 13, { zoom: 1 }).length === 0, "13 px misses");
});

check("pick: 面要素内部命中，外部按 6px 容差", () => {
  const block = target({
    kind: "block",
    id: "ZB",
    shape: "area",
    coords: [[0, 0], [100, 0], [100, 100], [0, 100]],
    priority: pick.PICK_PRIORITY.block,
    selection: { kind: "block", id: "ZB" },
  });
  assert(pick.collectCandidates([block], 50, 50, { zoom: 1 })[0].distancePx === 0, "inside is 0 px");
  assert(pick.collectCandidates([block], 103, 50, { zoom: 1 }).length === 1, "3 px outside still hits");
  assert(pick.collectCandidates([block], 120, 50, { zoom: 1 }).length === 0, "20 px outside misses");
});

check("pick: bbox 预筛不误伤跨点折线", () => {
  const line = target({ coords: [[0, 0], [400, 0], [400, 400]] });
  const hits = pick.collectCandidates([line], 400, 200, { zoom: 1 });
  assert(hits.length === 1, "segment far from the first vertex still hits");
});

check("pick: 同址优先级表与交互指南一致", () => {
  const order = [
    "road_interchange",
    "transit_metro",
    "transit_tram",
    "transit_brt",
    "rail_intercity",
    "road_highway",
    "road_express",
    "road_arterial",
    "road_greenway",
    "road_collector",
    "road_local",
    "transit_bus",
    "transit_microbus",
  ];
  for (let i = 0; i < order.length - 1; i++) {
    assert(
      pick.priorityOfSubType(order[i]) > pick.priorityOfSubType(order[i + 1]),
      order[i] + " should outrank " + order[i + 1]
    );
  }
  assert(pick.priorityOfSubType("road_arterial") < pick.PICK_PRIORITY.facility, "设施最高");
  assert(pick.priorityOfSubType("未分类") === pick.PICK_PRIORITY.other, "unknown falls back");
});

check("pick: 骨架底纹可点，但排在所有正式要素之后", () => {
  assert(pick.pickPriorityOf("road_arterial", true) === pick.PICK_PRIORITY.context, "底纹统一降级到 context");
  assert(pick.pickPriorityOf("road_arterial", false) === pick.PICK_PRIORITY.arterial, "非底纹保持原级");
  // 最低的正式要素（微循环 350）也要压过底纹；底纹彼此之间同优先级、按距离分先后。
  assert(pick.PICK_PRIORITY.context < pick.priorityOfSubType("transit_microbus"), "微循环 > 底纹");
  assert(pick.PICK_PRIORITY.context > pick.PICK_PRIORITY.block, "底纹 > 街区色块");

  const closer = target({ id: "CTX", priority: pick.pickPriorityOf("road_collector", true), coords: [[0, 0], [100, 0]], selection: { kind: "feature", id: "CTX" } });
  const farther = target({ id: "ART", priority: pick.pickPriorityOf("road_arterial", true), coords: [[0, 5], [100, 5]], selection: { kind: "feature", id: "ART" } });
  const order = pick.collectCandidates([farther, closer], 50, 0, { zoom: 1 });
  assert(order.length === 2 && order[0].id === "CTX" && order[1].id === "ART", "同为底纹时近者优先");

  const road = target({ id: "ROAD", priority: pick.pickPriorityOf("road_arterial", false), coords: [[0, 6], [100, 6]], selection: { kind: "feature", id: "ROAD" } });
  const hits = pick.collectCandidates([closer, road], 50, 0, { zoom: 1 });
  assert(hits[0].id === "ROAD", "更远的主干道仍压过底纹支道（底纹让位）");
});

check("layers: 骨架底纹细类是唯一真值，且都降级到 context 档", () => {
  const layers = loadCityTs("layers.ts");
  for (const sub of ["road_local", "road_alley", "road_greenway", "transit_bus", "transit_microbus"]) {
    assert(layers.isSkeletonContext(sub), sub + " 应当算骨架底纹");
    assert(pick.pickPriorityOf(sub, true) === pick.PICK_PRIORITY.context, sub + " 降级到 context");
  }
  // ④支道 / 次干道是"两层成网"的骨干层，骨架读法下全彩 + 路名，不是底纹。
  for (const sub of ["road_highway", "road_express", "road_arterial", "road_collector", "road_interchange", "transit_metro", "transit_tram", "transit_brt", "rail_intercity", "water_ferry"]) {
    assert(!layers.isSkeletonContext(sub), sub + " 是骨架成员，不该压成底纹");
    assert(pick.pickPriorityOf(sub, false) === pick.priorityOfSubType(sub), sub + " 用正常优先级");
  }
  assert(!layers.isSkeletonContext(null) && !layers.isSkeletonContext(undefined) && !layers.isSkeletonContext(""), "空值不算底纹");
});

check("dim: 骨架读法只压底线类，④支道是骨架成员（全彩）", () => {
  const dim = loadCityTs("dim.ts");
  const line = (id, extra) => Object.assign({ id, isContext: false, isReserve: false, shoreLinked: false, corridorMatch: false }, extra);
  const view = { selectedKind: null, selectedId: null, readMode: "skeleton" };
  const collector = line("road_collector");
  const local = line("road_local", { isContext: true });
  assert(dim.trafficAlpha(collector, view) === 1, "④支道在骨架读法下必须全彩");
  assert(dim.trafficAlpha(local, view) === 0.16, "街坊路是底纹，压到 0.16");
  assert(dim.trafficAlpha(local, { ...view, readMode: "full" }) === 1, "全量读法不压暗");
  assert(dim.trafficAlpha(local, { ...view, selectedKind: "feature", selectedId: "road_local" }) === 1, "被选中的底纹提回全彩");
  assert(dim.trafficAlpha(local, { ...view, corridorCode: "T1", corridorMatch: false }) === 0.16, "走廊聚焦也压暗底纹");
});

check("dim: 骨架压暗只跟细类走，岸线关联只在岸线阅读态豁免", () => {
  const dim = loadCityTs("dim.ts");
  const shoreCtx = { id: "CO_X", isContext: true, isReserve: false, shoreLinked: true, corridorMatch: false };
  assert(dim.trafficAlpha(shoreCtx, { readMode: "skeleton" }) === 0.16, "岸线关联的底纹在骨架读法下同样压暗");
  assert(dim.trafficAlpha(shoreCtx, { readMode: "skeleton", highlightShore: true }) === 1, "岸线阅读态豁免岸线关联要素");
  const plain = { id: "RD", isContext: false, isReserve: false, shoreLinked: false, corridorMatch: false };
  assert(dim.trafficAlpha(plain, { readMode: "skeleton", highlightShore: true }) === 0.18, "岸线阅读态压暗无关要素");
  const ctxPlain = { ...plain, isContext: true };
  assert(dim.trafficAlpha(ctxPlain, { readMode: "skeleton", highlightShore: true }) === 0.18, "后写的岸线规则覆盖骨架底纹");
});

check("pick: sameSelection 忽略并入角色，只看 kind/id", () => {
  assert(pick.sameSelection({ kind: "facility", id: "F1" }, { kind: "facility", id: "F1", trafficIds: ["A"] }), "same");
  assert(!pick.sameSelection({ kind: "facility", id: "F1" }, { kind: "feature", id: "F1" }), "kind matters");
  assert(pick.sameSelection(null, null), "both empty");
  assert(!pick.sameSelection({ kind: "feature", id: "A" }, null), "one empty");
});

// ---- keyboard shortcuts (src/pages/city/shortcuts.ts) ---------------------
const shortcuts = loadCityTs("shortcuts.ts");

check("shortcuts: token 不重复（一个按键只归一个动作）", () => {
  const seen = new Map();
  for (const def of shortcuts.SHORTCUTS) {
    for (const token of def.tokens) {
      assert(!seen.has(token), "token 重复: " + token + " (" + seen.get(token) + " / " + def.id + ")");
      seen.set(token, def.id);
    }
  }
  assert(seen.size > 20, "快捷键表过小");
});

check("shortcuts: 主要按键命中正确的动作", () => {
  const m = (event, ctx) => shortcuts.matchShortcut(event, ctx || {});
  assert(m({ key: "1" }).id === "phase-1", "1 → phase-1");
  assert(m({ key: "5" }).id === "phase-5", "5 → phase-5");
  assert(m({ key: "[" }).id === "phase-prev", "[ → phase-prev");
  assert(m({ key: "]" }).id === "phase-next", "] → phase-next");
  assert(m({ key: "0" }).id === "view-all", "0 → view-all");
  assert(m({ key: "+" }).id === "zoom-in", "+ → zoom-in");
  assert(m({ key: "=" }).id === "zoom-in", "= → zoom-in");
  assert(m({ key: "-" }).id === "zoom-out", "- → zoom-out");
  assert(m({ key: "m" }).id === "mode-cycle", "m → mode-cycle");
  assert(m({ key: "M" }).id === "mode-cycle", "大写 M 同样命中");
  assert(m({ key: "?" }).id === "help", "? → help");
  assert(m({ key: "ArrowLeft" }).id === "pan-left", "方向键 → 平移");
  assert(m({ key: "Delete" }).id === "delete", "Delete → delete");
  assert(m({ key: "Backspace" }).id === "delete", "Backspace → delete");
  assert(m({ key: "Escape" }).id === "escape", "Esc → escape");
});

check("shortcuts: 修饰键的边界", () => {
  const m = (event) => shortcuts.matchShortcut(event, {});
  assert(m({ key: "ArrowDown", altKey: true }).id === "cycle-next", "Alt+↓ → 同址循环");
  assert(m({ key: "ArrowUp", altKey: true }).id === "cycle-prev", "Alt+↑ → 同址反向");
  // Alt+M 是地图独占（layout.ts），不能被模式循环抢走
  assert(m({ key: "m", altKey: true }) === null, "Alt+M 不归快捷键表");
  assert(m({ key: "m", ctrlKey: true }) === null, "Ctrl+M 不接管");
  assert(m({ key: "m", metaKey: true }) === null, "Cmd+M 不接管");
  assert(shortcuts.shortcutToken({ key: "ArrowDown", altKey: true }) === "alt+arrowdown", "token 规范化");
  assert(shortcuts.shortcutToken({ key: "M", shiftKey: true }) === "m", "Shift+字母按字符匹配");
});

check("shortcuts: 输入框 / 模态 / 选单里的接管范围", () => {
  const m = (event, ctx) => shortcuts.matchShortcut(event, ctx);
  assert(m({ key: "3" }, { typing: true }) === null, "输入框里不触发");
  assert(m({ key: "ArrowDown", altKey: true }, { typing: true }) === null, "输入框里也不抢 Alt+↓");
  assert(m({ key: "?" }, { typing: true }) === null, "输入框里 ? 只打字");
  assert(m({ key: "3" }, { modal: true }) === null, "模态浮层里不切阶段");
  assert(m({ key: "Escape" }, { modal: true }).id === "escape", "模态浮层只留 Esc");
  assert(m({ key: "3" }, { menu: true }) === null, "选单里数字不抢");
  assert(m({ key: "Escape" }, { menu: true }).id === "escape", "选单里 Esc 仍归选单（外层先处理）");
});

check("shortcuts: isTypingTarget 只认输入控件", () => {
  assert(shortcuts.isTypingTarget({ tagName: "INPUT" }), "input");
  assert(shortcuts.isTypingTarget({ tagName: "textarea" }), "textarea 大小写");
  assert(shortcuts.isTypingTarget({ tagName: "SELECT" }), "select");
  assert(shortcuts.isTypingTarget({ tagName: "DIV", isContentEditable: true }), "contenteditable");
  assert(!shortcuts.isTypingTarget({ tagName: "BUTTON" }), "按钮不算输入");
  assert(!shortcuts.isTypingTarget(null), "null 安全");
});

check("shortcuts: 帮助面板覆盖表里的每一项且不重复", () => {
  const sections = shortcuts.shortcutHelpSections();
  const flat = sections.flatMap((group) => group.items);
  assert(flat.length === shortcuts.SHORTCUTS.length, "帮助面板条目数不一致");
  const keys = flat.map((item) => item.keys);
  assert(new Set(keys).size === keys.length, "帮助面板有重复按键");
  assert(sections.every((group) => group.items.length > 0), "空分组应被丢弃");
  assert(sections.length === shortcuts.SHORTCUT_GROUPS.length, "分组应全部有内容");
});


// ---- 图层真值 (src/pages/city/layers.ts) ---------------------------------
const layers = loadCityTs("layers.ts");

check("layers: subtypeOn 同时认图层组与细类开关", () => {
  const all = { zones: true, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true };
  assert(layers.subtypeOn("road_arterial", all, {}) === true, "默认该画");
  assert(layers.subtypeOn("road_arterial", { ...all, road: false }, {}) === false, "道路组关掉");
  assert(layers.subtypeOn("road_arterial", all, { road_arterial: false }) === false, "细类关掉");
  assert(layers.subtypeOn("transit_metro", all, {}) === true, "地铁归轨道组");
  assert(layers.subtypeOn("transit_metro", { ...all, rail: false }, {}) === false, "轨道组关掉则地铁也不画");
  assert(layers.subtypeOn("", all, {}) === false && layers.subtypeOn(undefined, all, {}) === false, "空细类不画");
});

check("layers: drawnNow 补齐模式排除与阶段读法", () => {
  const all = { zones: true, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true };
  const base = { groups: all, visSub: {}, phase: 5 };
  assert(layers.drawnNow({ subType: "transit_bus", phase: 3 }, { ...base, mode: "traffic" }) === true, "交通模式公交该画");
  assert(layers.drawnNow({ subType: "transit_bus", phase: 3 }, { ...base, mode: "integrated" }) === false, "综合不画常规公交");
  assert(layers.drawnNow({ subType: "transit_microbus", phase: 3 }, { ...base, mode: "integrated" }) === false, "综合不画微循环");
  assert(layers.drawnNow({ subType: "road_local", phase: 4 }, { ...base, mode: "traffic", phaseOnly: true }) === false, "仅新增只看本阶段");
  assert(layers.drawnNow({ subType: "road_local", phase: 5 }, { ...base, mode: "traffic", phaseOnly: true }) === true, "本阶段新增该画");
  assert(layers.drawnNow({ subType: "road_local", phase: 6 }, { ...base, mode: "traffic" }) === false, "未来阶段不画");
  assert(layers.drawnNow(null, { ...base, mode: "traffic" }) === false, "空对象安全");
});

check("layers: 站点必须有此刻在画的线路撑着", () => {
  const all = { zones: true, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true };
  const ctx = { groups: all, visSub: { transit_bus: false }, mode: "traffic", phase: 5, phaseOnly: false };
  const multiRole = { trafficPoints: [{ subType: "transit_bus", phase: 5 }, { subType: "transit_tram", phase: 5 }], stationRefs: [] };
  assert(layers.siteNetworkSources(multiRole).length === 2, "两个角色都算来源");
  assert(layers.siteHasVisibleNetwork(multiRole, ctx) === true, "关掉公交仍剩电车，站点该留");
  assert(layers.siteHasVisibleNetwork({ trafficPoints: [{ subType: "transit_bus", phase: 5 }], stationRefs: [] }, ctx) === false, "唯一来源被关，站点该收");
  assert(layers.siteHasVisibleNetwork({ trafficPoints: [], stationRefs: [{ subType: "transit_metro", phase: 3 }] }, ctx) === true, "线路停靠也算来源");
  assert(layers.siteHasVisibleNetwork({ trafficPoints: [], stationRefs: [] }, ctx) === false, "无交通理由不落点");
  const future = { trafficPoints: [], stationRefs: [{ subType: "transit_metro", phase: 6 }] };
  assert(layers.siteHasVisibleNetwork(future, ctx) === false, "只有没通车的线路撑着时不落点");
  assert(layers.siteHasVisibleNetwork(future, { ...ctx, phase: 6 }) === true, "到阶段 6 就该出现");
});

check("layers: 地铁圆环在用地模式常显、在交通/综合跟图层走", () => {
  const all = { zones: true, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true };
  assert(layers.metroSymbolOn("zoning", { ...all, rail: false }, {}) === true, "用地预设关了轨道仍显站");
  assert(layers.metroSymbolOn("zoning", { ...all, rail: false }, { transit_metro: false }) === true, "用地模式不受交通细类开关影响");
  assert(layers.metroSymbolOn("traffic", all, {}) === true, "交通默认在图");
  assert(layers.metroSymbolOn("traffic", { ...all, rail: false }, {}) === false, "轨道关掉时圆环退场");
  assert(layers.metroSymbolOn("traffic", { ...all, sites: false }, {}) === false, "场站勾选收起时退场");
  assert(layers.metroSymbolOn("integrated", all, { transit_metro: false }) === false, "关掉地铁细类时退场");
});

check("layers: 真实索引里交通模式的站点都能追溯到在画的线路", () => {
  const indexModule = loadTs("cityIndex.ts");
  const traffic = readContent("traffic");
  const zoning = readContent("zoning");
  const index = indexModule.createCityIndex(traffic, zoning, {
    facilityColor: () => "#000",
    trafficColor: () => "#000",
  });
  const all = { zones: true, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true };
  const ctx = { groups: all, visSub: {}, mode: "traffic", phase: 5, phaseOnly: false };
  const shown = indexModule.activeSites(index, 5).filter((s) => !s.facility || layers.HUB_LAYERS.includes(s.facility.layer));
  const stranded = shown.filter((s) => !layers.siteHasVisibleNetwork(s, ctx));
  // 当前数据里只有一个：FAC_S9_GATE（东溟货运查验与待车区）没有任何线路停靠。
  assert(stranded.length === 1 && stranded[0].id === "FAC_S9_GATE", "不该出现成片无线路场站：" + stranded.map((s) => s.id).join(","));
  // 阶段读法：P1 时只应有被 P1 线路撑着的站点
  const p1 = indexModule.activeSites(index, 1).filter((s) => !s.facility || layers.HUB_LAYERS.includes(s.facility.layer));
  const p1Visible = p1.filter((s) => layers.siteHasVisibleNetwork(s, { ...ctx, phase: 1 }));
  assert(p1Visible.length > 0 && p1Visible.length <= p1.length, "P1 站点数应在 0 与全量之间");
  // 所有线路都关掉 → 一个站点都不该留
  const off = { zones: true, road: false, rail: false, transit: false, airwater: false, shore: false, sites: true };
  const noneShown = shown.filter((s) => layers.siteHasVisibleNetwork(s, { ...ctx, groups: off }));
  assert(noneShown.length === 0, "全路网关掉后不该有站点残留");
});

for (const line of checks) console.log(line);
