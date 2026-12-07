import type { DraftLoadResult } from "./storage";

export function applyDraftLoadStatus(el: HTMLElement | null, result: DraftLoadResult<unknown>): void {
  if (!el) return;
  el.dataset.draftStatus = result.status;
  el.classList.toggle("save-error", result.status === "stale" || result.status === "invalid");
  el.classList.toggle("save-warn", result.status === "stale");
  if (result.status === "fresh") {
    el.textContent = "已恢复本地草稿" + savedAt(result.savedAt);
    el.title = "草稿基于当前 contentHash";
  } else if (result.status === "stale") {
    el.textContent = "本地草稿基于旧版本 · 可导出";
    el.title = "旧草稿不会覆盖当前定稿；请导出后交给 agent 处理";
  } else if (result.status === "invalid") {
    el.textContent = "本地草稿损坏 · 未载入";
    el.title = result.error || "";
  } else {
    el.textContent = "已同步定稿";
    el.title = "";
  }
}

export function markDraftSaved(el: HTMLElement | null, savedAtValue?: string): void {
  if (!el) return;
  el.dataset.draftStatus = "fresh";
  el.classList.remove("save-error", "save-warn");
  el.textContent = "草稿已暂存" + savedAt(savedAtValue);
  el.title = "已写入浏览器本地存储";
}

export function markDraftSaveFailed(el: HTMLElement | null, error: string): void {
  if (!el) return;
  el.dataset.draftStatus = "failed";
  el.classList.add("save-error");
  el.classList.remove("save-warn");
  el.textContent = "草稿写入失败 · 请立即导出";
  el.title = error;
}

export function markDraftReset(el: HTMLElement | null): void {
  if (!el) return;
  el.dataset.draftStatus = "none";
  el.classList.remove("save-error", "save-warn");
  el.textContent = "已恢复定稿";
  el.title = "";
}

export function markDraftExported(el: HTMLElement | null, label: string): void {
  if (!el) return;
  el.dataset.draftStatus = "exported";
  el.classList.add("save-warn");
  el.classList.remove("save-error");
  el.textContent = label;
  el.title = "文件已下载；可交给 agent 执行 plan.py propose";
}

export function markImportFailed(el: HTMLElement | null, errors: string[]): void {
  if (!el) return;
  el.dataset.draftStatus = "import-failed";
  el.classList.add("save-error");
  el.textContent = "导入失败 · 原草稿保留";
  el.title = errors.slice(0, 12).join("\n");
}

export function markImportApplied(el: HTMLElement | null): void {
  if (!el) return;
  el.classList.remove("save-error", "save-warn");
  el.textContent = "导入已应用 · 草稿已暂存";
  el.title = "";
}

function savedAt(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return " · " + date.toLocaleTimeString();
}
