/**
 * 城市建设页的键盘快捷键表（纯数据 + 纯函数，不碰 DOM 状态）。
 *
 * 设计约束（改之前先读）：
 * 1. **不接管带 Ctrl / Cmd 的组合键**——那是浏览器 / 系统的地盘（`matchShortcut` 直接返回 null）。
 * 2. 焦点在输入控件（input / textarea / select / contenteditable）时一律不接管，`/` 搜索、
 *    检查器表单里打字都不会被快捷键打断。
 * 3. 立交图册这类模态浮层打开时，只留 `Esc`。同址选单打开时由 `main.ts` 先处理方向键 /
 *    Enter / Esc，本表兜底。
 * 4. 表就是帮助面板的唯一事实源（`? 或 H` 弹的那个面板），新增键只在这里加一行。
 */

export interface ShortcutDef {
  id: string;
  /** 帮助面板里的分组 id（见 SHORTCUT_GROUPS）。 */
  group: string;
  /** 帮助面板里显示的按键。 */
  keys: string;
  /** 帮助面板里的说明。 */
  label: string;
  /** 匹配用的 token（小写、modifier 用 `+` 连接，见 shortcutToken）。 */
  tokens: string[];
  /** 是否在帮助面板里单独强调（高频键）。 */
  primary?: boolean;
}

export const SHORTCUT_GROUPS = [
  { id: "phase", label: "阶段与视图" },
  { id: "mode", label: "模式与工具" },
  { id: "layer", label: "图层与阅读" },
  { id: "select", label: "选中与编辑" },
];

export const SHORTCUTS: ShortcutDef[] = [
  // ── 阶段与视图 ──
  { id: "phase-1", group: "phase", keys: "1", label: "切到 P1", tokens: ["1"], primary: true },
  { id: "phase-2", group: "phase", keys: "2", label: "切到 P2", tokens: ["2"], primary: true },
  { id: "phase-3", group: "phase", keys: "3", label: "切到 P3", tokens: ["3"], primary: true },
  { id: "phase-4", group: "phase", keys: "4", label: "切到 P4", tokens: ["4"], primary: true },
  { id: "phase-5", group: "phase", keys: "5", label: "切到 P5", tokens: ["5"], primary: true },
  { id: "phase-prev", group: "phase", keys: "[", label: "上一阶段", tokens: ["["], primary: true },
  { id: "phase-next", group: "phase", keys: "]", label: "下一阶段", tokens: ["]"], primary: true },
  { id: "view-all", group: "phase", keys: "0", label: "回到全图视图", tokens: ["0"] },
  { id: "zoom-in", group: "phase", keys: "+", label: "以视口中心放大", tokens: ["+", "="] },
  { id: "zoom-out", group: "phase", keys: "-", label: "以视口中心缩小", tokens: ["-", "_"] },
  { id: "pan-left", group: "phase", keys: "←", label: "视野左移", tokens: ["arrowleft"] },
  { id: "pan-right", group: "phase", keys: "→", label: "视野右移", tokens: ["arrowright"] },
  { id: "pan-up", group: "phase", keys: "↑", label: "视野上移", tokens: ["arrowup"] },
  { id: "pan-down", group: "phase", keys: "↓", label: "视野下移", tokens: ["arrowdown"] },

  // ── 模式与工具 ──
  { id: "mode-cycle", group: "mode", keys: "M", label: "循环切换 综合 / 交通 / 用地", tokens: ["m"], primary: true },
  { id: "tool-select", group: "mode", keys: "V", label: "查看工具", tokens: ["v"] },
  { id: "tool-edit", group: "mode", keys: "E", label: "编辑工具（顶点）", tokens: ["e"] },
  { id: "tool-line", group: "mode", keys: "L", label: "画路（仅交通模式）", tokens: ["l"] },
  { id: "tool-point", group: "mode", keys: "P", label: "标点（仅交通模式）", tokens: ["p"] },
  { id: "tool-facility", group: "mode", keys: "F", label: "标设施（仅用地模式）", tokens: ["f"] },

  // ── 图层与阅读 ──
  { id: "toggle-shore", group: "layer", keys: "S", label: "岸线按需叠加", tokens: ["s"], primary: true },
  { id: "toggle-reserve", group: "layer", keys: "R", label: "预留聚焦", tokens: ["r"] },
  { id: "toggle-readmode", group: "layer", keys: "B", label: "骨架 / 全量读法", tokens: ["b"] },
  { id: "toggle-compare", group: "layer", keys: "C", label: "阶段对比（分屏）", tokens: ["c"] },

  // ── 选中与编辑 ──
  { id: "copy-ai-context", group: "select", keys: "Y", label: "复制 AI 上下文（选中项或光标坐标）", tokens: ["y"] },
  { id: "cycle-prev", group: "select", keys: "Alt+↑", label: "同址上一个要素", tokens: ["alt+arrowup"], primary: true },
  { id: "cycle-next", group: "select", keys: "Alt+↓", label: "同址下一个要素", tokens: ["alt+arrowdown"], primary: true },
  { id: "draw-commit", group: "select", keys: "Enter", label: "完成画路", tokens: ["enter"] },
  { id: "delete", group: "select", keys: "Delete", label: "删除选中（可撤销）", tokens: ["delete", "backspace"] },
  { id: "escape", group: "select", keys: "Esc", label: "关选单 / 取消选中", tokens: ["escape"], primary: true },
  { id: "help", group: "select", keys: "?", label: "快捷键总览（再按 Esc 关闭）", tokens: ["?", "h"] },
];

/** 焦点在输入控件时一律不接管（`/` 搜索、检查器表单）。 */
export function isTypingTarget(el: unknown): boolean {
  if (!el || typeof el !== "object") return false;
  const node = el as { tagName?: string; isContentEditable?: boolean };
  const tag = String(node.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return node.isContentEditable === true;
}

/** 键盘事件 → 匹配 token（小写、modifier 用 `+` 连接）。带 Ctrl / Cmd 的一律不接管。 */
export function shortcutToken(event: {
  key?: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): string | null {
  if (event.ctrlKey || event.metaKey) return null;
  const raw = String(event.key || "");
  if (!raw) return null;
  const key = raw.length === 1 ? raw.toLowerCase() : raw.toLowerCase();
  const parts: string[] = [];
  if (event.altKey) parts.push("alt");
  // Shift 只在功能键 / 方向键上参与匹配；单字符键用它打出来的那个字符（"+"、"?"）匹配。
  if (event.shiftKey && raw.length > 1) parts.push("shift");
  parts.push(key);
  return parts.join("+");
}

export interface ShortcutContext {
  /** 焦点在输入控件里。 */
  typing?: boolean;
  /** 模态浮层（立交图册）打开中。 */
  modal?: boolean;
  /** 同址选单打开中（方向键 / Enter / Esc 归选单）。 */
  menu?: boolean;
}

/** 事件 → 命中的快捷键定义；不命中返回 null。 */
export function matchShortcut(event: Parameters<typeof shortcutToken>[0] & { key?: string }, ctx: ShortcutContext = {}): ShortcutDef | null {
  if (ctx.typing) return null;
  const token = shortcutToken(event);
  if (!token) return null;
  if (ctx.modal) return SHORTCUTS.find((def) => def.id === "escape" && def.tokens.includes(token)) || null;
  if (ctx.menu && token !== "escape") return null;
  return SHORTCUTS.find((def) => def.tokens.includes(token)) || null;
}

/** 帮助面板的数据：按分组切好，空组丢弃。 */
export function shortcutHelpSections(): Array<{ id: string; label: string; items: Array<{ keys: string; label: string; primary: boolean }> }> {
  return SHORTCUT_GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    items: SHORTCUTS.filter((def) => def.group === group.id).map((def) => ({
      keys: def.keys,
      label: def.label,
      primary: !!def.primary,
    })),
  })).filter((group) => group.items.length > 0);
}
