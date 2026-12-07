/** Shared shell plumbing: theme, build badge, campaign stat, fatal error. */
import { initTheme, bindThemeToggle } from "./theme";

export function initShell(): void {
  initTheme();
  bindThemeToggle(document.getElementById("theme-toggle"));
  initRailHints();
}

function initRailHints(): void {
  document.querySelectorAll<HTMLElement>(".rail").forEach((rail) => {
    if (rail.querySelector(":scope > .rail-scroll")) return;

    const scroll = document.createElement("div");
    scroll.className = "rail-scroll";
    while (rail.firstChild) scroll.appendChild(rail.firstChild);

    const hint = document.createElement("div");
    hint.className = "rail-hint";
    hint.textContent = "↓ 向下滚动查看更多";

    rail.appendChild(scroll);
    rail.appendChild(hint);

    const update = () => {
      const overflow = scroll.scrollHeight > scroll.clientHeight + 6;
      hint.classList.toggle("show", overflow);
      hint.classList.toggle(
        "at-end",
        scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 6
      );
    };

    scroll.addEventListener("scroll", update, { passive: true });
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(update).observe(scroll);
    if (typeof MutationObserver !== "undefined") {
      new MutationObserver(update).observe(scroll, { childList: true, subtree: true });
    }
    update();
  });
}

export function setBuildBadge(buildId: string): void {
  const el = document.getElementById("build-id");
  if (el) el.textContent = buildId;
}

export function setCampaign(code: string, meta: string): void {
  const codeEl = document.getElementById("campaign-code");
  const metaEl = document.getElementById("campaign-meta");
  if (codeEl) codeEl.textContent = code;
  if (metaEl) metaEl.textContent = meta;
}

export function shortPhaseName(name: string, max = 16): string {
  const base = String(name || "").split(/[：:]/)[0].trim();
  return base.length > max ? base.slice(0, max) + "…" : base;
}

export function showFatal(message: string): void {
  const pre = document.createElement("pre");
  pre.className = "fatal";
  pre.textContent = message;
  document.body.replaceChildren(pre);
}
