import { downloadJSON } from "./dom";

export type ProposalPage = "index" | "traffic" | "zoning";
export type ProposalDataset = "strategy" | "traffic" | "zoning";

export interface ProposalOperation {
  op: "add" | "update" | "remove";
  dataset: ProposalDataset;
  collection: string;
  id?: string;
  fields?: Record<string, unknown>;
  item?: Record<string, unknown>;
}

export interface WorkbenchProposal {
  id: string;
  title: string;
  reason: string;
  createdAt: string;
  baseContentHash: string;
  buildId: string;
  base: { contentHash: string; buildId: string };
  operations: ProposalOperation[];
  summary: { add: number; update: number; remove: number };
}

export interface ProposalBuildResult {
  proposal: WorkbenchProposal | null;
  changeCount: number;
  errors: string[];
}

const PAGE_DATASET: Record<ProposalPage, ProposalDataset> = {
  index: "strategy",
  traffic: "traffic",
  zoning: "zoning",
};

const PAGE_COLLECTIONS: Record<ProposalPage, string[]> = {
  index: ["features"],
  traffic: ["features", "shorelines"],
  zoning: ["blocks", "facilities"],
};

const PAGE_TITLE: Record<ProposalPage, string> = {
  index: "发展战略草稿变更",
  traffic: "路网交通草稿变更",
  zoning: "区域设施草稿变更",
};

function stable(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + stable(record[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function asItems(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

function diffCollection(
  base: Record<string, unknown>[],
  current: Record<string, unknown>[],
  dataset: ProposalDataset,
  collection: string,
  operations: ProposalOperation[],
  errors: string[]
): void {
  const before = new Map(base.map((item) => [String(item.id), item]));
  const after = new Map(current.map((item) => [String(item.id), item]));

  for (const [id, item] of after) {
    if (!before.has(id)) {
      operations.push({ op: "add", dataset, collection, item });
    }
  }
  for (const [id, item] of before) {
    if (!after.has(id)) {
      operations.push({ op: "remove", dataset, collection, id });
      continue;
    }
    const next = after.get(id)!;
    const fields: Record<string, unknown> = {};
    for (const key of Object.keys(next)) {
      if (key === "id") continue;
      if (!(key in item) || stable(item[key]) !== stable(next[key])) {
        fields[key] = next[key];
      }
    }
    for (const key of Object.keys(item)) {
      if (key !== "id" && !(key in next)) {
        errors.push(`${collection}/${id}: 暂不支持删除字段 ${key}；可改回原值或整项替换`);
      }
    }
    if (Object.keys(fields).length) {
      operations.push({ op: "update", dataset, collection, id, fields });
    }
  }
}

/** Convert the current page draft into a plan.py-compatible proposal. */
export function buildProposal(
  page: ProposalPage,
  baseDataset: Record<string, unknown>,
  currentDataset: Record<string, unknown>,
  baseContentHash: string,
  buildId: string
): ProposalBuildResult {
  const dataset = PAGE_DATASET[page];
  const operations: ProposalOperation[] = [];
  const errors: string[] = [];
  for (const collection of PAGE_COLLECTIONS[page]) {
    diffCollection(
      asItems(baseDataset[collection]),
      asItems(currentDataset[collection]),
      dataset,
      collection,
      operations,
      errors
    );
  }
  const add = operations.filter((op) => op.op === "add").length;
  const update = operations.filter((op) => op.op === "update").length;
  const remove = operations.filter((op) => op.op === "remove").length;
  const changeCount = add + update + remove;
  if (!changeCount && !errors.length) {
    return { proposal: null, changeCount: 0, errors: [] };
  }
  const now = new Date();
  const id = `ui-${page}-${now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}`;
  const proposal: WorkbenchProposal = {
    id,
    title: PAGE_TITLE[page],
    reason: "由前端草稿相对当前定稿自动生成；请先 propose 校验，再 apply。",
    createdAt: now.toISOString(),
    baseContentHash,
    buildId,
    base: { contentHash: baseContentHash, buildId },
    operations,
    summary: { add, update, remove },
  };
  return { proposal, changeCount, errors };
}

export function downloadProposal(page: ProposalPage, proposal: WorkbenchProposal): void {
  downloadJSON(`proposal-${page}-${proposal.id}.json`, proposal);
}
