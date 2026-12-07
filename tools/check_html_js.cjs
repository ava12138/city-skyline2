#!/usr/bin/env node
/* Validate inline <script> blocks and generated data payloads. */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const pages = ["index.html", "traffic.html", "zoning.html"];
const dataFiles = [
  ["data/strategy.js", "CS2_STRATEGY"],
  ["data/traffic.js", "CS2_TRAFFIC"],
  ["data/zoning.js", "CS2_ZONING"],
];
let failed = false;

for (const page of pages) {
  const file = path.join(root, page);
  if (!fs.existsSync(file)) {
    console.error(`[FAIL] missing page: ${page}`);
    failed = true;
    continue;
  }
  const html = fs.readFileSync(file, "utf8");
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  let n = 0;
  while ((m = re.exec(html))) {
    n += 1;
    try {
      new Function(m[1]);
    } catch (e) {
      failed = true;
      console.error(`[FAIL] ${page} inline block ${n}: ${e.message}`);
    }
  }
  if (n === 0) {
    console.error(`[FAIL] ${page}: no inline script found`);
    failed = true;
  } else {
    console.log(`[OK] ${page}: ${n} inline script block(s)`);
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
        console.log(`[OK] ${rel}: window.${varName} (${data.blocks.length} blocks, ${data.facilities.length} facilities)`);
      }
    } else if (!Array.isArray(data.features)) {
      console.error(`[FAIL] ${rel}: missing features`);
      failed = true;
    } else {
      console.log(`[OK] ${rel}: window.${varName} (${data.features.length} features)`);
    }
  } catch (e) {
    console.error(`[FAIL] ${rel}: runtime parse error: ${e.message}`);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log("[OK] HTML inline scripts and generated payloads are valid");
