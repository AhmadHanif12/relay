import { useSyncExternalStore } from 'react';

export type ThemePref = 'system' | 'light' | 'dark';
const KEY = 'relay-theme';
const mq = matchMedia('(prefers-color-scheme: dark)');
const subs = new Set<() => void>();

const read = (): ThemePref => { try { const v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : 'system'; } catch { return 'system'; } };
let pref = read();

export const isDark = () => (pref === 'system' ? mq.matches : pref === 'dark');

function apply() {
  const root = document.documentElement;
  if (pref === 'system') delete root.dataset.theme; else root.dataset.theme = pref;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', isDark() ? '#1F1E1B' : '#FAF9F5');
  subs.forEach((f) => f());
}

export function setTheme(p: ThemePref) {
  pref = p;
  try { if (p === 'system') localStorage.removeItem(KEY); else localStorage.setItem(KEY, p); } catch { /* private mode */ }
  const root = document.documentElement;
  root.classList.add('theme-switching');
  apply();
  setTimeout(() => root.classList.remove('theme-switching'), 300);
}

mq.addEventListener('change', apply);
apply();

const subscribe = (f: () => void) => { subs.add(f); return () => subs.delete(f); };
export const useThemePref = () => useSyncExternalStore(subscribe, () => pref);
export const useDark = () => useSyncExternalStore(subscribe, isDark);
