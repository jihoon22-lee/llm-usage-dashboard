/**
 * Orthogonal Theme (Light / Dark / System) + 4 Accent colors (emerald, blue, violet, amber).
 * Zero inline style strings; sets data-theme & data-accent on <html>.
 */

export type ThemeMode = 'system' | 'light' | 'dark';
export type AccentColor = 'emerald' | 'blue' | 'violet' | 'amber';

export const ACCENTS: { id: AccentColor; label: string; swatch: string }[] = [
  { id: 'emerald', label: 'Emerald', swatch: '#10b981' },
  { id: 'blue', label: 'Blue', swatch: '#3b82f6' },
  { id: 'violet', label: 'Violet', swatch: '#8b5cf6' },
  { id: 'amber', label: 'Amber', swatch: '#f59e0b' },
];

const MODE_KEY = 'llmThemeMode';
const ACCENT_KEY = 'llmAccent';

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, val: string): void {
  try {
    localStorage.setItem(key, val);
  } catch {
    // Ignore restricted storage environments.
  }
}

export function getSavedThemeMode(): ThemeMode {
  const saved = readStorage(MODE_KEY);
  if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  return 'system';
}

export function getSavedAccent(): AccentColor {
  const saved = readStorage(ACCENT_KEY);
  if (saved === 'emerald' || saved === 'blue' || saved === 'violet' || saved === 'amber') return saved;
  return 'emerald';
}

export function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

const DEFAULT_SERIES_COLORS = ['#10b981', '#3b82f6', '#8b5cf6', '#f59e0b', '#ec4899', '#06b6d4', '#6366f1', '#84cc16'];
const DEFAULT_TOKEN_COLORS = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#ec4899'];

let cachedThemeKey = '';
let cachedSeriesColors: string[] | null = null;
let cachedTokenColors: string[] | null = null;

function currentThemeKey(): string {
  const ds = document.documentElement.dataset;
  return `${ds.theme ?? ''}|${ds.accent ?? ''}`;
}

export function applyTheme(mode: ThemeMode, accent: AccentColor): 'light' | 'dark' {
  writeStorage(MODE_KEY, mode);
  writeStorage(ACCENT_KEY, accent);
  const resolved = resolveTheme(mode);
  cachedThemeKey = '';
  cachedSeriesColors = null;
  cachedTokenColors = null;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.accent = accent;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', resolved === 'dark' ? '#09090b' : '#fafafa');
    }
  }
  return resolved;
}

export function getSeriesColors(): string[] {
  if (typeof window === 'undefined') return DEFAULT_SERIES_COLORS;
  const key = currentThemeKey();
  if (cachedSeriesColors && cachedThemeKey === key) return cachedSeriesColors;
  const cs = getComputedStyle(document.documentElement);
  const colors = Array.from({ length: 8 }, (_, i) => cs.getPropertyValue(`--series-${i}`).trim() || '#10b981');
  cachedThemeKey = key;
  cachedSeriesColors = colors;
  cachedTokenColors = null;
  return colors;
}

export function getTokenColors(): string[] {
  if (typeof window === 'undefined') return DEFAULT_TOKEN_COLORS;
  const key = currentThemeKey();
  if (cachedTokenColors && cachedThemeKey === key) return cachedTokenColors;
  const cs = getComputedStyle(document.documentElement);
  const colors = Array.from({ length: 5 }, (_, i) => cs.getPropertyValue(`--token-${i}`).trim() || '#3b82f6');
  cachedThemeKey = key;
  cachedTokenColors = colors;
  return colors;
}
