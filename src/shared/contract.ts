import type { WorkbenchState } from "./data";

export interface ContractWarning {
  code: string;
  message: string;
}

/**
 * Lightweight runtime contract check.  Missing/unknown UI metadata should
 * degrade visibly, not silently render as a wrong style.
 */
export function validateWorkbenchContracts(state: WorkbenchState): ContractWarning[] {
  const warnings: ContractWarning[] = [];
  const traffic = state.traffic;
  if (!traffic) return warnings;
  const features = traffic.features || [];
  const featureIds = new Set(features.map((f) => f.id));
  const shorelines = traffic.shorelines || [];
  const shoreIds = new Set(shorelines.map((s) => s.id));
  const classes = traffic.shoreClasses || {};

  for (const shore of shorelines) {
    if (!classes[shore.shoreClass]) {
      warnings.push({
        code: "unknown-shore-class",
        message: `岸线 ${shore.id} 使用了未注册的 shoreClass: ${shore.shoreClass}`,
      });
    }
    if (shore.linkedRoadId && !featureIds.has(shore.linkedRoadId)) {
      warnings.push({
        code: "missing-linked-road",
        message: `岸线 ${shore.id} 的 linkedRoadId 找不到道路: ${shore.linkedRoadId}`,
      });
    }
  }
  for (const feature of features) {
    if (feature.linkedShoreId && !shoreIds.has(feature.linkedShoreId)) {
      warnings.push({
        code: "missing-linked-shore",
        message: `要素 ${feature.id} 的 linkedShoreId 找不到岸线: ${feature.linkedShoreId}`,
      });
    }
  }

  const counts = state.manifest?.counts || {};
  const countChecks: Array<[string, unknown, number]> = [
    ["strategyFeatures", counts.strategyFeatures, state.strategy.features.length],
    ["trafficFeatures", counts.trafficFeatures, traffic.features.length],
  ];
  if (state.zoning) {
    countChecks.push(
      ["zoningBlocks", counts.zoningBlocks, state.zoning.blocks.length],
      ["zoningFacilities", counts.zoningFacilities, state.zoning.facilities.length]
    );
  }
  for (const [key, expected, actual] of countChecks) {
    if (typeof expected === "number" && expected !== actual) {
      warnings.push({
        code: "count-mismatch",
        message: `${key} 与 manifest 不一致：manifest ${expected}，当前数据 ${actual}`,
      });
    }
  }

  for (const [name, data] of [
    ["traffic", traffic],
    ["zoning", state.zoning],
    ["strategy", state.strategy],
  ] as const) {
    if (!data) continue;
    const phases = data.phases || [];
    if (!phases.length) {
      warnings.push({ code: "missing-phases", message: `${name}.phases 为空` });
    } else if (phases.some((p) => !p.label || !p.meta)) {
      warnings.push({ code: "phase-copy", message: `${name}.phases 缺少 label/meta` });
    }
  }

  return warnings;
}

export function showContractWarnings(warnings: ContractWarning[]): void {
  const id = "contract-warning";
  let box = document.getElementById(id);
  if (!warnings.length) {
    box?.remove();
    return;
  }
  warnings.forEach((w) => console.warn("[UI contract] " + w.message));
  if (!box) {
    box = document.createElement("div");
    box.id = id;
    box.className = "contract-warning";
    document.body.appendChild(box);
  }
  box.innerHTML =
    `<div class="contract-warning-head"><b>数据契约提示</b>` +
    `<button type="button" aria-label="关闭">×</button></div>` +
    `<ul>${warnings.map((w) => `<li>${escapeHtml(w.message)}</li>`).join("")}</ul>`;
  const close = box.querySelector("button");
  if (close) close.onclick = () => box?.remove();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
