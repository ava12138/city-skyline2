const PHASE_KEY = "cs2_ui_v2:phase";

/** Read the shared phase from URL, then localStorage, then the page default. */
export function readSharedPhase(fallback: number): number {
  let value = fallback;
  try {
    const query = new URLSearchParams(location.search).get("phase");
    if (query !== null && query !== "") {
      const parsed = Number(query);
      if (Number.isFinite(parsed)) value = Math.round(parsed);
    } else {
      // `Number(null)` is 0, which would silently pin every fresh visit to P1.
      const stored = localStorage.getItem(PHASE_KEY);
      if (stored !== null && stored !== "") {
        const parsed = Number(stored);
        if (Number.isFinite(parsed)) value = Math.round(parsed);
      }
    }
  } catch {
    /* storage/URL unavailable: keep fallback */
  }
  return value;
}

/** Persist the phase across the three pages and keep a shareable URL. */
export function writeSharedPhase(phase: number): void {
  try {
    localStorage.setItem(PHASE_KEY, String(phase));
  } catch {
    /* private mode: URL still carries the state */
  }
  try {
    const url = new URL(location.href);
    url.searchParams.set("phase", String(phase));
    history.replaceState(null, "", url.toString());
  } catch {
    /* ignore non-browser environments */
  }
}

export function clampPhase(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}
