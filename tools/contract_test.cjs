#!/usr/bin/env node
/* Unit test for the pure UI contract validator. */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const source = fs.readFileSync(
  path.join(__dirname, "..", "src", "shared", "contract.ts"),
  "utf8"
);
const output = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText;
const mod = { exports: {} };
new Function("exports", "module", "require", output)(mod.exports, mod, require);
const { validateWorkbenchContracts } = mod.exports;

const state = {
  manifest: {
    counts: {
      strategyFeatures: 1,
      trafficFeatures: 1,
      zoningBlocks: 1,
      zoningFacilities: 1,
    },
  },
  strategy: { features: [{}], phases: [{ id: 1, code: "P1", name: "x", label: "x", meta: "y" }] },
  traffic: {
    features: [{ id: "F1", linkedShoreId: "missing-shore" }],
    shorelines: [{ id: "S1", shoreClass: "unknown-class", linkedRoadId: "missing-road" }],
    shoreClasses: {},
  },
  zoning: {
    blocks: [],
    facilities: [],
    phases: [{ id: 1, code: "P1", name: "x", label: "x", meta: "y" }],
  },
};

const warnings = validateWorkbenchContracts(state);
const codes = new Set(warnings.map((w) => w.code));
const expected = [
  "unknown-shore-class",
  "missing-linked-road",
  "missing-linked-shore",
  "count-mismatch",
];
const missing = expected.filter((code) => !codes.has(code));
if (missing.length) {
  console.error("[FAIL] contract test missing:", missing.join(", "));
  process.exit(1);
}
console.log("[OK] contract test:", warnings.length, "warnings across", [...codes].join(", "));
