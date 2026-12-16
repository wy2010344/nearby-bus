/**
 * 范围半径（查询半径）的取值与换算
 *
 * 滑块用「指数刻度」：0–100 的位置映射到 100 m – 2000 m，
 * 这样小半径一段（300–600 m 这种最常用的区间）占的滑块行程更长，调得更细；
 * 大半径（1–2 km）压缩到后面几格，避免一滑就冲过头。
 * 数字输入框可以直接输入任意米数，两者共享同一套换算。
 */
export const R_MIN = 100;
export const R_MAX = 2000;
export const R_DEFAULT = 500;
/** 滑块档位（0–1000），档位越多，拖动出来的半径越接近手输的整数 */
export const SLIDER_STEPS = 1000;

/** 夹到合法范围并取整 */
export function clampRadius(r: number): number {
  const n = Math.round(Number(r));
  if (!Number.isFinite(n)) return R_DEFAULT;
  return Math.min(R_MAX, Math.max(R_MIN, n));
}

/** 滑块位置（0–100）→ 米 */
export function sliderToRadius(pos: number | string): number {
  const p = Math.min(SLIDER_STEPS, Math.max(0, Number(pos) || 0));
  return clampRadius(R_MIN * (R_MAX / R_MIN) ** (p / SLIDER_STEPS));
}

/** 米 → 滑块位置（0–100） */
export function radiusToSlider(radius: number): number {
  const v = clampRadius(radius);
  return Math.round((SLIDER_STEPS * Math.log(v / R_MIN)) / Math.log(R_MAX / R_MIN));
}

/** 显示用文本：500 → "500 m"，1500 → "1.5 km" */
export function formatRadius(radius: number): string {
  const v = clampRadius(radius);
  if (v >= 1000) {
    const km = v / 1000;
    return `${Number.isInteger(km) ? km : km.toFixed(1)} km`;
  }
  return `${v} m`;
}
