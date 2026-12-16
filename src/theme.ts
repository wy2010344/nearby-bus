/**
 * 昼夜主题。
 *
 * 三种模式：
 *   auto  —— 按本地时间自动切换（06:30–18:30 算白天，其余算夜间）
 *   day   —— 固定白天：浅色面板 + 浅色底图
 *   night —— 固定夜间：深色面板 + 深色底图
 *
 * 模式记在 localStorage；实际生效的主题写在 <html data-theme="day|night"> 上，
 * CSS 靠这个属性换一整套变量，地图（mapview.ts）监听 themechange 事件换底图样式。
 */

export type ThemeMode = 'auto' | 'day' | 'night';
export type ResolvedTheme = 'day' | 'night';

export const THEME_MODES: readonly ThemeMode[] = ['auto', 'day', 'night'];
export const THEME_PREF_KEY = 'nearby-bus:theme';

/** 白天时段（本地时间，小时可带小数） */
export const DAY_START_HOUR = 6.5;
export const DAY_END_HOUR = 18.5;

/** 浏览器地址栏 / PWA 标题栏配色 */
export const THEME_COLORS: Record<ResolvedTheme, string> = {
  day: '#e8edf3',
  night: '#0c0f14',
};

/** 该时刻是否算白天 */
export function isDayTime(date: Date = new Date()): boolean {
  const h = date.getHours() + date.getMinutes() / 60;
  return h >= DAY_START_HOUR && h < DAY_END_HOUR;
}

/** 模式 → 实际主题（auto 走本地时间） */
export function resolveTheme(mode: ThemeMode, date: Date = new Date()): ResolvedTheme {
  if (mode === 'day' || mode === 'night') return mode;
  return isDayTime(date) ? 'day' : 'night';
}

/** 模式循环顺序：自动 → 白天 → 夜间 → 自动 */
export function nextMode(mode: ThemeMode): ThemeMode {
  const i = THEME_MODES.indexOf(mode);
  return THEME_MODES[(i + 1) % THEME_MODES.length];
}

function isThemeMode(v: unknown): v is ThemeMode {
  return v === 'auto' || v === 'day' || v === 'night';
}

export function loadThemeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(THEME_PREF_KEY);
    return isThemeMode(v) ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function saveThemeMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(THEME_PREF_KEY, mode);
  } catch {
    /* ignore */
  }
}

/** 距离下一次昼夜切换还有多久（毫秒） */
export function msUntilNextSwitch(date: Date = new Date()): number {
  const toStart = DAY_START_HOUR * 3600000;
  const toEnd = DAY_END_HOUR * 3600000;
  const ms = date.getTime() - date.getTimezoneOffset() * 60000;
  const dayMs = ms % 86400000;
  let target = isDayTime(date) ? toEnd : toStart;
  if (target <= dayMs) target += 86400000;
  return target - dayMs;
}

export interface ThemeController {
  getMode(): ThemeMode;
  getResolved(): ResolvedTheme;
  setMode(next: string): void;
  cycle(): void;
}

export interface ThemeChangeDetail {
  mode: ThemeMode;
  resolved: ResolvedTheme;
}

/**
 * 主题控制器。
 */
export function createThemeController({
  onChange,
}: { onChange?: (resolved: ResolvedTheme, mode: ThemeMode) => void } = {}): ThemeController {
  let mode: ThemeMode = loadThemeMode();
  let resolved: ResolvedTheme = resolveTheme(mode);
  let timer = 0;

  function apply(): void {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved === 'day' ? 'light' : 'dark';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_COLORS[resolved]);
    document.dispatchEvent(
      new CustomEvent<ThemeChangeDetail>('themechange', { detail: { mode, resolved } }),
    );
    onChange?.(resolved, mode);
  }

  function schedule(): void {
    clearTimeout(timer);
    if (mode !== 'auto') return;
    // 到切换点时再算一次，避免长时间开着页面错过昼夜变化
    timer = window.setTimeout(() => {
      const next = resolveTheme(mode);
      if (next !== resolved) {
        resolved = next;
        apply();
      }
      schedule();
    }, Math.max(1000, msUntilNextSwitch()));
  }

  function setMode(next: string): void {
    mode = isThemeMode(next) ? next : 'auto';
    saveThemeMode(mode);
    resolved = resolveTheme(mode);
    apply();
    schedule();
  }

  apply();
  schedule();

  return {
    getMode: () => mode,
    getResolved: () => resolved,
    setMode,
    cycle: () => setMode(nextMode(mode)),
  };
}
