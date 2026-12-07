const UI_PREFIX = "cs2_ui_v2:";
const DRAFT_PREFIX = "cs2_draft_v2:";

export type DraftLoadStatus = "none" | "fresh" | "stale" | "invalid";

export interface DraftEnvelope<T> {
  page: string;
  baseContentHash: string;
  savedAt: string;
  data: T;
}

export interface DraftLoadResult<T> {
  status: DraftLoadStatus;
  data: T | null;
  savedAt?: string;
  baseContentHash?: string;
  error?: string;
}

export interface DraftSaveResult {
  ok: boolean;
  error?: string;
  savedAt?: string;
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

  let envelope: DraftEnvelope<T>;
  try {
    envelope = JSON.parse(raw) as DraftEnvelope<T>;
  } catch (error) {
    return { status: "invalid", data: null, error: "草稿 JSON 损坏：" + describeStorageError(error) };
  }
  if (!envelope || envelope.page !== page || !("data" in envelope)) {
    return { status: "invalid", data: null, error: "草稿格式不完整" };
  }
  if (envelope.baseContentHash !== contentHash) {
    return {
      status: "stale",
      data: envelope.data,
      savedAt: envelope.savedAt,
      baseContentHash: envelope.baseContentHash,
    };
  }
  return {
    status: "fresh",
    data: envelope.data,
    savedAt: envelope.savedAt,
    baseContentHash: envelope.baseContentHash,
  };
}

export function saveDraft<T>(page: string, data: T, contentHash: string): DraftSaveResult {
  try {
    const savedAt = new Date().toISOString();
    const envelope: DraftEnvelope<T> = {
      page,
      baseContentHash: contentHash,
      savedAt,
      data,
    };
    localStorage.setItem(DRAFT_PREFIX + page, JSON.stringify(envelope));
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
