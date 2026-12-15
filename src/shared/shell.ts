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

    let pending = false;
    const update = () => {
      // Coalesce: the rail is observed by both ResizeObserver and
      // MutationObserver, and a single render can fire several times.  Reading
      // scrollHeight/clientHeight forces layout, so do it once per frame and
      // only touch the class list when the answer actually changed.
      if (pending) return;
      pending = true;
      window.requestAnimationFrame(() => {
        pending = false;
        const overflow = scroll.scrollHeight > scroll.clientHeight + 6;
        const atEnd = scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 6;
        if (hint.classList.contains("show") !== overflow) hint.classList.toggle("show", overflow);
        if (hint.classList.contains("at-end") !== atEnd) hint.classList.toggle("at-end", atEnd);
      });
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

/** 阶段名自带 "P1 " 前缀；标题位已经单独显示阶段码时，先剥掉它，避免 "P1 P1 彤湾起步"。 */
export function stripPhaseCode(text: string): string {
  const raw = String(text || "");
  const stripped = raw.replace(/^P\s*\d+\s*[·・:：\-—]?\s*/i, "").trim();
  return stripped || raw.trim();
}

export function shortPhaseName(name: string, max = 16): string {
  const base = stripPhaseCode(String(name || "").split(/[：:]/)[0]);
  return base.length > max ? base.slice(0, max) + "…" : base;
}

export function showFatal(message: string): void {
  const pre = document.createElement("pre");
  pre.className = "fatal";
  pre.textContent = message;
  document.body.replaceChildren(pre);
}
