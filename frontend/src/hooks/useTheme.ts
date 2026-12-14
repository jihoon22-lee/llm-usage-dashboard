import { useCallback, useEffect, useState } from 'react';
import {
  applyTheme,
  getSavedAccent,
  getSavedThemeMode,
  type AccentColor,
  type ThemeMode,
} from '../lib/theme';

export function useTheme() {
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getSavedThemeMode());
  const [accent, setAccent] = useState<AccentColor>(() => getSavedAccent());
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() =>
    applyTheme(getSavedThemeMode(), getSavedAccent())
  );

  useEffect(() => {
    setResolvedTheme(applyTheme(themeMode, accent));
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (themeMode === 'system') setResolvedTheme(applyTheme('system', accent));
    };
    mq?.addEventListener?.('change', onChange);
    return () => mq?.removeEventListener?.('change', onChange);
  }, [themeMode, accent]);

  const toggleTheme = useCallback(() => {
    setThemeMode(resolvedTheme === 'dark' ? 'light' : 'dark');
  }, [resolvedTheme]);

  const setTheme = useCallback((mode: ThemeMode, nextAccent: AccentColor) => {
    setThemeMode(mode);
    setAccent(nextAccent);
  }, []);

  return { themeMode, accent, resolvedTheme, toggleTheme, setTheme };
}
