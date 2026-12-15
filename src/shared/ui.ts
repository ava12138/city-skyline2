import { escapeHtml } from "./dom";
import type { PhaseDef, UiCopy, ViewDef } from "./types";

export function phaseLabel(p: PhaseDef): string {
  return p.label || p.code || "";
}

export function phaseMeta(p: PhaseDef): string {
  return p.meta || p.pop || "";
}

const phaseButtonCache = new WeakMap<
  HTMLElement,
  { phases: PhaseDef[]; active: number; onSelect: (phase: number) => void }
>();

export function renderPhaseButtons(
  container: HTMLElement | null,
  phases: PhaseDef[],
  active: number,
  onSelect: (phase: number) => void
): void {
  if (!container) return;
  // Re-rendering five buttons on every phase click (and every render) is
  // needless DOM churn; the content only depends on the phase list + active id.
  const cached = phaseButtonCache.get(container);
  if (
    cached &&
    cached.phases === phases &&
    cached.active === active &&
    cached.onSelect === onSelect &&
    container.childElementCount
  ) {
    return;
  }
  phaseButtonCache.set(container, { phases, active, onSelect });
  container.innerHTML = phases
    .map((p) => {
      const classes = ["phase-node"];
      if (p.inRange) classes.push("in-range");
      if (p.id === active) classes.push("active");
      return (
        `<button data-phase="${p.id}" class="${classes.join(" ")}" role="tab"` +
        (p.disabled ? " disabled" : "") +
        `><span class="code">${escapeHtml(p.code)}</span>` +
        `<span class="label">${escapeHtml(phaseLabel(p))}</span>` +
        `<span class="meta">${escapeHtml(phaseMeta(p))}</span></button>`
      );
    })
    .join("");
  container.querySelectorAll<HTMLButtonElement>("button[data-phase]").forEach((button) => {
    button.onclick = () => {
      if (button.disabled) return;
      onSelect(parseInt(button.dataset.phase || "0", 10));
    };
  });
}

export function renderViewButtons(
  container: HTMLElement,
  views: ViewDef[],
  active: string,
  onSelect: (view: ViewDef) => void
): void {
  container.innerHTML = views
    .map(
      (v) =>
        `<button data-bm="${escapeHtml(v.id)}" class="${v.id === active ? "active" : ""}">` +
        `${escapeHtml(v.label)}</button>`
    )
    .join("");
  container.querySelectorAll<HTMLButtonElement>("button[data-bm]").forEach((button) => {
    button.onclick = () => {
      const view = views.find((v) => v.id === button.dataset.bm);
      if (!view) return;
      container.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === button));
      onSelect(view);
    };
  });
}

export function populatePhaseSelect(
  select: HTMLSelectElement,
  phases: PhaseDef[],
  includeDisabled = false
): void {
  const list = phases.filter((p) => includeDisabled || !p.disabled);
  select.innerHTML = list
    .map((p) => `<option value="${p.id}">${escapeHtml(p.code)} ${escapeHtml(phaseLabel(p))}</option>`)
    .join("");
}

export interface GuideRenderOptions {
  /**
   * 首屏只展开前 N 条，其余折进「展开全部」。
   * 右栏默认态是"此刻要用的 3 条 + 可展开的全量"，不是一整面说明墙；0 表示全部展开。
   */
  collapseAfter?: number;
}

export function renderGuide(
  titleEl: HTMLElement | null,
  bodyEl: HTMLElement | null,
  copy: UiCopy | undefined,
  fallbackTitle: string,
  options: GuideRenderOptions = {}
): void {
  if (titleEl) titleEl.textContent = copy?.guideTitle || fallbackTitle;
  if (!bodyEl) return;
  const guide = copy?.guide || [];
  const items = guide
    .map((item) => {
      if (!item) return "";
      if (typeof item === "string") return `<p class="rail-copy">${escapeHtml(item)}</p>`;
      const title = item.title ? `<b>${escapeHtml(item.title)}</b>` : "";
      return `<p class="rail-copy">${title}${escapeHtml(item.body || "")}</p>`;
    })
    .filter(Boolean);
  const collapseAfter = Math.max(0, options.collapseAfter ?? 0);
  bodyEl.innerHTML =
    collapseAfter > 0 && items.length > collapseAfter
      ? items.slice(0, collapseAfter).join("") +
        `<details class="guide-more"><summary>展开全部 ${items.length} 条</summary>` +
        items.slice(collapseAfter).join("") +
        "</details>"
      : items.join("");
}

export function findView(views: ViewDef[], id: string | undefined): ViewDef | undefined {
  return views.find((v) => v.id === id) || views[0];
}
