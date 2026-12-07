const UI_PREFIX = "cs2_ui_v2:";
const DRAFT_PREFIX = "cs2_draft_v2:";

interface DraftEnvelope<T> {
  page: string;
  baseContentHash: string;
  savedAt: string;
  data: T;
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
 * Drafts are explicitly tied to the built contentHash.  A draft made against
 * an older content build is ignored instead of silently shadowing the source.
 */
export function loadDraft<T>(page: string, contentHash: string): T | null {
  try {
    const raw = localStorage.getItem(DRAFT_PREFIX + page);
    if (!raw) return null;
    const envelope = JSON.parse(raw) as DraftEnvelope<T>;
    if (envelope.page !== page || envelope.baseContentHash !== contentHash) return null;
    return envelope.data;
  } catch {
    return null;
  }
}

export function saveDraft<T>(page: string, data: T, contentHash: string): void {
  try {
    const envelope: DraftEnvelope<T> = {
      page,
      baseContentHash: contentHash,
      savedAt: new Date().toISOString(),
      data,
    };
    localStorage.setItem(DRAFT_PREFIX + page, JSON.stringify(envelope));
  } catch {
    /* quota: caller still has the export button */
  }
}

export function clearDraft(page: string): void {
  try {
    localStorage.removeItem(DRAFT_PREFIX + page);
  } catch {
    /* ignore */
  }
}
