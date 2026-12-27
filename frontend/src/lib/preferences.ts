import { useState } from 'react';

export function readChoice<T>(key: string, parse: (v: unknown) => T, fallback: T): T {
  try {
    return parse(JSON.parse(localStorage.getItem(key) ?? 'null'));
  } catch {
    return fallback;
  }
}

export function useChoice<T>(key: string, parse: (v: unknown) => T, fallback: T) {
  const [choice, setChoice] = useState(() => readChoice(key, parse, fallback));
  const [temporary, setTemporary] = useState(false);
  const save = (next: T) => {
    setChoice(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  };
  return [choice, save, temporary] as const;
}

export const FAVORITES_KEY = 'llmFavoriteRoutes';
export function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((x): x is string => typeof x === 'string'))] : [];
}

export function favoriteFirst(routes: string[], favorites: string[]) {
  const set = new Set(favorites);
  return [...routes].sort((a, b) => Number(set.has(b)) - Number(set.has(a)));
}
