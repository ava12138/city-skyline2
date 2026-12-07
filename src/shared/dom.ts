/** Small DOM helpers; page modules intentionally stay close to imperative SVG. */

export function $(id: string): any {
  const el = document.getElementById(id);
  if (!el) throw new Error("missing element #" + id);
  return el;
}

export function svgEl(tag: string, attrs: Record<string, string | number> = {}): any {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag) as any;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

export function downloadText(
  name: string,
  text: string,
  type = "text/plain;charset=utf-8"
): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
}

export function downloadJSON(name: string, data: unknown): void {
  downloadText(name, JSON.stringify(data, null, 2), "application/json;charset=utf-8");
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
