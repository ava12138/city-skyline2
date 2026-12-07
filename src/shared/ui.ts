import { escapeHtml } from "./dom";
import type { PhaseDef, UiCopy, ViewDef } from "./types";

export function phaseLabel(p: PhaseDef): string {
  return p.label || p.code || "";
}

export function phaseMeta(p: PhaseDef): string {
  return p.meta || p.pop || "";
}

export function renderPhaseButtons(
  container: HTMLElement,
  phases: PhaseDef[],
  active: number,
  onSelect: (phase: number) => void
): void {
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

export function renderGuide(
  titleEl: HTMLElement | null,
  bodyEl: HTMLElement | null,
  copy: UiCopy | undefined,
  fallbackTitle: string
): void {
  if (titleEl) titleEl.textContent = copy?.guideTitle || fallbackTitle;
  if (!bodyEl) return;
  const guide = copy?.guide || [];
  bodyEl.innerHTML = guide
    .map((item) => {
      if (!item) return "";
      if (typeof item === "string") return `<p class="rail-copy">${escapeHtml(item)}</p>`;
      const title = item.title ? `<b>${escapeHtml(item.title)}</b>` : "";
      return `<p class="rail-copy">${title}${escapeHtml(item.body || "")}</p>`;
    })
    .join("");
}

export function findView(views: ViewDef[], id: string | undefined): ViewDef | undefined {
  return views.find((v) => v.id === id) || views[0];
}
