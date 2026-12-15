/**
 * 舒缓曲线重采样：把稀疏控制点折线变成经过每个控制点的连续缓曲线。
 *  centripetal Catmull-Rom（sqrt 弦长参数化）转 Hermite 采样：
 *  - 曲线严格经过所有控制点（站点 / 立交 / 换乘点不离线）；
 *  - 共线点保持直线（桥面、网格街道不被扭弯）；
 *  - 转角 > 150° 视为折返尖峰，在该点断开分别平滑（避免泪滴环）；
 *  - 转角 25°–70° 逐步阻尼切线，抑制急弯外侧鼓包。
 * 前端 SVG / Canvas 位图 / scripts/render_maps.py 共用同一算法，保证三处像素一致。
 */
export type CurvePt = [number, number];

function turnDeg(a: readonly number[], b: readonly number[], c: readonly number[]): number {
  const d1 = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const d2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
  return ((((d2 - d1) * 180) / Math.PI + 180) % 360) - 180;
}

function damp(turn: number): number {
  const t = Math.abs(turn);
  if (t <= 25) return 1;
  if (t >= 70) return 0.3;
  return 1 - (0.7 * (t - 25)) / 45;
}

/** step：采样步长（底图像素），越小越圆滑；默认 4px ≈ 40m。 */
export function smoothPolyline(coords: readonly (readonly number[])[], step = 4): CurvePt[] {
  const n = coords.length;
  const pts: CurvePt[] = coords.map((p): CurvePt => [p[0], p[1]]);
  if (n < 3) return pts;
  const runs: CurvePt[][] = [];
  let cur: CurvePt[] = [pts[0]];
  for (let i = 1; i < n - 1; i++) {
    cur.push(pts[i]);
    if (Math.abs(turnDeg(coords[i - 1], coords[i], coords[i + 1])) > 150) {
      runs.push(cur);
      cur = [pts[i]];
    }
  }
  cur.push(pts[n - 1]);
  runs.push(cur);
  const out: CurvePt[] = [];
  const push = (p: CurvePt) => {
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  };
  for (const run of runs) {
    const m = run.length;
    if (m < 3) {
      run.forEach(push);
      continue;
    }
    const span: number[] = [];
    for (let i = 0; i < m - 1; i++) span.push(Math.max(1e-6, Math.sqrt(Math.hypot(run[i + 1][0] - run[i][0], run[i + 1][1] - run[i][1]))));
    const tan: CurvePt[] = [];
    for (let i = 0; i < m; i++) {
      if (i === 0) tan.push([run[1][0] - run[0][0], run[1][1] - run[0][1]]);
      else if (i === m - 1) tan.push([run[m - 1][0] - run[m - 2][0], run[m - 1][1] - run[m - 2][1]]);
      else {
        const d = damp(turnDeg(run[i - 1], run[i], run[i + 1]));
        const k = (span[i] / (span[i - 1] + span[i])) * d;
        tan.push([(run[i + 1][0] - run[i - 1][0]) * k, (run[i + 1][1] - run[i - 1][1]) * k]);
      }
    }
    for (let i = 0; i < m - 1; i++) {
      const p0 = run[i];
      const p1 = run[i + 1];
      const m0 = tan[i];
      const m1 = tan[i + 1];
      const dist = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      const steps = Math.max(2, Math.min(32, Math.ceil(dist / step)));
      for (let s = i === 0 ? 0 : 1; s <= steps; s++) {
        const t = s / steps;
        const t2 = t * t;
        const t3 = t2 * t;
        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;
        push([h00 * p0[0] + h10 * m0[0] + h01 * p1[0] + h11 * m1[0], h00 * p0[1] + h10 * m0[1] + h01 * p1[1] + h11 * m1[1]]);
      }
    }
  }
  return out;
}

/** SVG / 字符串输出便利封装。 */
export function smoothPointsAttr(coords: readonly (readonly number[])[], step = 4): string {
  return smoothPolyline(coords, step)
    .map((p) => `${round2(p[0])},${round2(p[1])}`)
    .join(" ");
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
