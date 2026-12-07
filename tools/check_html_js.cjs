#!/usr/bin/env node
/* Check the Vite page entries and the generated legacy data payloads. */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const pages = [
  { file: "index.html", entry: "/src/pages/index/main.ts" },
  { file: "traffic.html", entry: "/src/pages/traffic/main.ts" },
  { file: "zoning.html", entry: "/src/pages/zoning/main.ts" },
];
const dataFiles = [
  ["data/strategy.js", "CS2_STRATEGY"],
  ["data/traffic.js", "CS2_TRAFFIC"],
  ["data/zoning.js", "CS2_ZONING"],
];
let failed = false;

for (const page of pages) {
  const file = path.join(root, page.file);
  if (!fs.existsSync(file)) {
    console.error(`[FAIL] missing page: ${page.file}`);
    failed = true;
    continue;
  }
  const html = fs.readFileSync(file, "utf8");
  const expected = `<script type="module" src="${page.entry}"></script>`;
  if (!html.includes(expected)) {
    console.error(`[FAIL] ${page.file}: missing module entry ${page.entry}`);
    failed = true;
    continue;
  }
  const modules = (html.match(/<script\b[^>]*type="module"/gi) || []).length;
  if (modules !== 1) {
    console.error(`[FAIL] ${page.file}: expected 1 module script, found ${modules}`);
    failed = true;
  } else {
    console.log(`[OK] ${page.file}: ${page.entry}`);
  }
}

for (const [rel, varName] of dataFiles) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) {
    console.error(`[FAIL] missing generated data: ${rel}`);
    failed = true;
    continue;
  }
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes(`window.${varName} =`)) {
    console.error(`[FAIL] ${rel}: missing window.${varName}`);
    failed = true;
    continue;
  }
  try {
    const sandbox = { window: {} };
    vm.runInNewContext(text, sandbox, { filename: rel });
    const data = sandbox.window[varName];
    if (!data || typeof data !== "object" || !data.meta) {
      console.error(`[FAIL] ${rel}: invalid payload shape`);
      failed = true;
    } else if (varName === "CS2_ZONING") {
      if (!Array.isArray(data.blocks) || !Array.isArray(data.facilities)) {
        console.error(`[FAIL] ${rel}: missing blocks/facilities`);
        failed = true;
      } else {
        console.log(`[OK] ${rel}: ${data.blocks.length} blocks, ${data.facilities.length} facilities`);
      }
    } else if (!Array.isArray(data.features)) {
      console.error(`[FAIL] ${rel}: missing features`);
      failed = true;
    } else {
      console.log(`[OK] ${rel}: ${data.features.length} features`);
    }
  } catch (e) {
    console.error(`[FAIL] ${rel}: runtime parse error: ${e.message}`);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log("[OK] page entries and generated payloads are valid");
