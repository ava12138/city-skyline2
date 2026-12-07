const LAYOUT_KEY = "cs2_ui_v2:layout";

interface LayoutState {
  left: boolean;
  right: boolean;
  mapOnly: boolean;
}

function loadLayout(): LayoutState {
  const fallback: LayoutState = { left: true, right: true, mapOnly: false };
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<LayoutState>;
    return {
      left: parsed.left !== false,
      right: parsed.right !== false,
      mapOnly: parsed.mapOnly === true,
    };
  } catch {
    return fallback;
  }
}

function persist(state: LayoutState): void {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(state));
  } catch {
    /* layout is best-effort */
  }
}

/**
 * Collapsible rails and a map-only mode for side-by-side play.  The map itself
 * stays put; pages listen for "workbench:layout" and preserve the camera
 * center/zoom after the viewport width changes.
 */
export function initLayout(): void {
  const app = document.querySelector<HTMLElement>(".app");
  if (!app) return;
  const state = loadLayout();
  const leftButton = document.getElementById("btn-toggle-left");
  const rightButton = document.getElementById("btn-toggle-right");
  const mapOnlyButton = document.getElementById("btn-map-only");

  const apply = () => {
    app.classList.toggle("rail-left-collapsed", !state.mapOnly && !state.left);
    app.classList.toggle("rail-right-collapsed", !state.mapOnly && !state.right);
    app.classList.toggle("map-only", state.mapOnly);
    leftButton?.setAttribute("aria-pressed", String(state.left));
    rightButton?.setAttribute("aria-pressed", String(state.right));
    mapOnlyButton?.setAttribute("aria-pressed", String(state.mapOnly));
    if (mapOnlyButton) {
      mapOnlyButton.textContent = state.mapOnly ? "退出独占" : "地图独占";
      mapOnlyButton.classList.toggle("active", state.mapOnly);
    }
    leftButton?.classList.toggle("active", state.left && !state.mapOnly);
    rightButton?.classList.toggle("active", state.right && !state.mapOnly);
    persist(state);
    requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("workbench:layout")));
  };

  leftButton?.addEventListener("click", () => {
    if (state.mapOnly) {
      state.mapOnly = false;
      state.left = true;
    } else {
      state.left = !state.left;
    }
    apply();
  });
  rightButton?.addEventListener("click", () => {
    if (state.mapOnly) {
      state.mapOnly = false;
      state.right = true;
    } else {
      state.right = !state.right;
    }
    apply();
  });
  mapOnlyButton?.addEventListener("click", () => {
    state.mapOnly = !state.mapOnly;
    apply();
  });

  window.addEventListener("keydown", (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "[") {
      event.preventDefault();
      state.left = !state.left;
      state.mapOnly = false;
      apply();
    } else if (event.key === "]") {
      event.preventDefault();
      state.right = !state.right;
      state.mapOnly = false;
      apply();
    } else if (event.key.toLowerCase() === "m") {
      event.preventDefault();
      state.mapOnly = !state.mapOnly;
      apply();
    }
  });

  apply();
  initExportMenus();
}

function initExportMenus(): void {
  document.querySelectorAll<HTMLDetailsElement>(".export-menu").forEach((details) => {
    const summary = details.querySelector<HTMLElement>("summary");
    const body = details.querySelector<HTMLElement>(".export-menu-body");
    if (!summary || !body) return;
    const place = () => {
      if (!details.open) return;
      const rect = summary.getBoundingClientRect();
      body.style.top = `${Math.round(rect.bottom + 4)}px`;
      body.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
    };
    details.addEventListener("toggle", place);
    window.addEventListener("resize", place);
    document.addEventListener("mousedown", (event) => {
      if (details.open && !details.contains(event.target as Node)) details.open = false;
    });
    body.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).closest("button")) details.open = false;
    });
  });
}
