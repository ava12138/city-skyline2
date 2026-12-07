const UI_PREFIX = "cs2_ui_v2:";
const DRAFT_PREFIX = "cs2_draft_v2:";
const DRAFT_PATCH_VERSION = 2;

export type DraftLoadStatus = "none" | "fresh" | "stale" | "invalid";

export interface DraftOperation {
  op: "add" | "update" | "remove";
  collection: string;
  id?: string;
  item?: Record<string, unknown>;
}

export interface DraftEnvelope<T> {
  page: string;
  baseContentHash: string;
  savedAt: string;
  data: T;
}

export interface DraftPatchEnvelope {
  v: typeof DRAFT_PATCH_VERSION;
  page: string;
  baseContentHash: string;
  savedAt: string;
  operations: DraftOperation[];
}

export interface DraftLoadResult<T> {
  status: DraftLoadStatus;
  data: T | null;
  operations?: DraftOperation[];
  savedAt?: string;
  baseContentHash?: string;
  error?: string;
}

export interface DraftSaveResult {
  ok: boolean;
  error?: string;
  savedAt?: string;
}

const PAGE_COLLECTIONS: Record<string, string[]> = {
  index: ["features"],
  traffic: ["features", "shorelines"],
  zoning: ["blocks", "facilities"],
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

/** Compact patch against the built content, used instead of storing a full draft. */
export function diffDraft(page: string, base: unknown, current: unknown): DraftOperation[] {
  const operations: DraftOperation[] = [];
  const recordBase = (base || {}) as Record<string, unknown>;
  const recordCurrent = (current || {}) as Record<string, unknown>;
  for (const collection of PAGE_COLLECTIONS[page] || []) {
    const before = new Map(asItems(recordBase[collection]).map((item) => [String(item.id), item]));
    const after = new Map(asItems(recordCurrent[collection]).map((item) => [String(item.id), item]));
    for (const [id, item] of after) {
      if (!before.has(id)) {
        operations.push({ op: "add", collection, item });
      } else if (stable(before.get(id)) !== stable(item)) {
        operations.push({ op: "update", collection, item });
      }
    }
    for (const id of before.keys()) {
      if (!after.has(id)) operations.push({ op: "remove", collection, id });
    }
  }
  return operations;
}

export function applyDraftOperations<T>(base: T, operations: DraftOperation[]): T {
  const next = cloneValue(base) as Record<string, unknown>;
  for (const operation of operations) {
    const collection = operation.collection;
    const items = Array.isArray(next[collection]) ? (next[collection] as Record<string, unknown>[]) : [];
    if (operation.op === "add" && operation.item) {
      items.push(operation.item);
    } else if (operation.op === "update" && operation.item) {
      const index = items.findIndex((item) => String(item.id) === String(operation.id ?? operation.item?.id));
      if (index >= 0) items[index] = operation.item;
    } else if (operation.op === "remove") {
      next[collection] = items.filter((item) => String(item.id) !== String(operation.id));
    }
    next[collection] = items;
  }
  return next as T;
}

function cloneValue<T>(value: T): T {
  if (typeof structuredClone === "function") return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

export function loadUI<T>(page: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(UI_PREFIX + page);
    return raw ? ({ ...fallback, ...JSON.parse(raw) } as T) : fallback;
  } catch {
    return fallback;
  }
}

export function saveUI(page: string, value: unknown): void {
  try {
    localStorage.setItem(UI_PREFIX + page, JSON.stringify(value));
  } catch {
    /* private mode / quota: UI prefs are best-effort */
  }
}

/**
 * Drafts are tied to the built contentHash.  A stale draft is returned with
 * status "stale" instead of being silently dropped, so the UI can still offer
 * an explicit export before the user decides to discard it.
 */
export function loadDraft<T>(page: string, contentHash: string): DraftLoadResult<T> {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(DRAFT_PREFIX + page);
  } catch (error) {
    return { status: "invalid", data: null, error: describeStorageError(error) };
  }
  if (!raw) return { status: "none", data: null };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { status: "invalid", data: null, error: "草稿 JSON 损坏：" + describeStorageError(error) };
  }
  if (!parsed || typeof parsed !== "object") {
    return { status: "invalid", data: null, error: "草稿格式不完整" };
  }

  const record = parsed as Record<string, unknown>;
  if (record.page !== page) {
    return { status: "invalid", data: null, error: "草稿格式不完整" };
  }

  const stale = record.baseContentHash !== contentHash;
  const meta = {
    savedAt: typeof record.savedAt === "string" ? record.savedAt : undefined,
    baseContentHash: typeof record.baseContentHash === "string" ? record.baseContentHash : undefined,
  };

  if (record.v === DRAFT_PATCH_VERSION && Array.isArray(record.operations)) {
    return {
      status: stale ? "stale" : "fresh",
      data: null,
      operations: record.operations as DraftOperation[],
      ...meta,
    };
  }

  if (!("data" in record)) {
    return { status: "invalid", data: null, error: "草稿格式不完整" };
  }
  return {
    status: stale ? "stale" : "fresh",
    data: record.data as T,
    ...meta,
  };
}

export function saveDraft<T>(page: string, data: T, contentHash: string, base?: T): DraftSaveResult {
  try {
    const savedAt = new Date().toISOString();
    const fullEnvelope: DraftEnvelope<T> = {
      page,
      baseContentHash: contentHash,
      savedAt,
      data,
    };
    let payload: DraftEnvelope<T> | DraftPatchEnvelope = fullEnvelope;
    if (base) {
      const operations = diffDraft(page, base, data);
      const patch: DraftPatchEnvelope = {
        v: DRAFT_PATCH_VERSION,
        page,
        baseContentHash: contentHash,
        savedAt,
        operations,
      };
      if (JSON.stringify(patch).length < JSON.stringify(fullEnvelope).length) payload = patch;
    }
    localStorage.setItem(DRAFT_PREFIX + page, JSON.stringify(payload));
    return { ok: true, savedAt };
  } catch (error) {
    return { ok: false, error: describeStorageError(error) };
  }
}

export function clearDraft(page: string): boolean {
  try {
    localStorage.removeItem(DRAFT_PREFIX + page);
    return true;
  } catch {
    return false;
  }
}

export function describeStorageError(error: unknown): string {
  const name = error && typeof error === "object" && "name" in error
    ? String((error as { name?: unknown }).name)
    : "";
  if (name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED") {
    return "浏览器存储配额已满";
  }
  if (name === "SecurityError") return "浏览器禁止本地存储";
  if (error instanceof Error && error.message) return error.message;
  return "本地存储写入失败";
}
