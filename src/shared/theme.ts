/** Global theme preference.  Stored under the documented cs2_ui_v2 namespace. */

export type Theme = "light" | "dark";

const THEME_KEY = "cs2_ui_v2:theme";
const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function readStored(): Theme | null {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  return media?.matches ? "dark" : "light";
}

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

/** 浏览器标签 / 状态栏跟着页面底色走，标签页图标旁边不再是一块白板。 */
const PLATE: Record<Theme, string> = { light: "#f3ecdf", dark: "#17130f" };

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", PLATE[theme]);
}

export function initTheme(): Theme {
  // The inline head script has already resolved ?theme / stored / system so the
  // first paint is correct.  Do not override that decision here.
  const preset = document.documentElement.dataset.theme;
  const stored = readStored();
  const theme: Theme =
    preset === "light" || preset === "dark"
      ? preset
      : stored ?? systemTheme();
  applyTheme(theme);

  // Only follow the OS while the user has not made an explicit choice.
  media?.addEventListener?.("change", () => {
    if (!readStored()) applyTheme(systemTheme());
  });

  return theme;
}

export function toggleTheme(): Theme {
  const next: Theme = currentTheme() === "dark" ? "light" : "dark";
  applyTheme(next);
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* private mode: theme still applies for this page */
  }
  return next;
}

export function bindThemeToggle(button: HTMLElement | null): void {
  if (!button) return;
  const sync = () => {
    const dark = currentTheme() === "dark";
    button.setAttribute("aria-pressed", String(dark));
    button.setAttribute("title", dark ? "切换到亮色" : "切换到暗色");
  };
  button.addEventListener("click", () => {
    toggleTheme();
    sync();
  });
  sync();
}
