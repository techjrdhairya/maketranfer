// Theme: system / light / dark. The class is applied before first paint by the inline script in index.html
// (same storage key), and kept in sync here. "system" follows the OS setting live.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useT } from './i18n';

export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'maketransfer_theme';

export function readTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {}
  return 'system';
}

export function applyTheme(choice: ThemeChoice) {
  const dark = choice === 'dark' || (choice === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const root = document.documentElement;
  root.classList.toggle('dark', dark);
  root.style.colorScheme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0b1020' : '#4f46e5');
}

interface Ctx { choice: ThemeChoice; setChoice: (c: ThemeChoice) => void }
const ThemeContext = createContext<Ctx>({ choice: 'system', setChoice: () => {} });

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [choice, setChoiceState] = useState<ThemeChoice>(readTheme);
  const setChoice = useCallback((c: ThemeChoice) => {
    setChoiceState(c);
    try { localStorage.setItem(KEY, c); } catch {}
    applyTheme(c);
  }, []);
  useEffect(() => {
    applyTheme(choice);
    if (choice !== 'system' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const on = () => applyTheme('system');
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, [choice]);
  const value = useMemo(() => ({ choice, setChoice }), [choice, setChoice]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};

export const useTheme = () => useContext(ThemeContext);

/** Three-way switch: system / light / dark. */
export const ThemeSwitcher: React.FC<{ className?: string }> = ({ className = '' }) => {
  const { choice, setChoice } = useTheme();
  const t = useT();
  const opts: Array<{ v: ThemeChoice; icon: React.ElementType; label: string }> = [
    { v: 'system', icon: Monitor, label: t('theme.system') },
    { v: 'light', icon: Sun, label: t('theme.light') },
    { v: 'dark', icon: Moon, label: t('theme.dark') },
  ];
  return (
    <div role="radiogroup" aria-label={t('theme.label')} className={`items-center rounded-xl bg-stone-100 p-0.5 ${className}`}>
      {opts.map(({ v, icon: Icon, label }) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={choice === v}
          aria-label={label}
          title={label}
          onClick={() => setChoice(v)}
          className={`w-8 h-8 rounded-[10px] flex items-center justify-center cursor-pointer transition-colors ${choice === v ? 'bg-white text-indigo-600 shadow-sm' : 'text-stone-500 hover:text-stone-800'}`}
        >
          <Icon className="w-4 h-4" />
        </button>
      ))}
    </div>
  );
};

/** One-tap theme button for the bottom bar: system -> light -> dark -> system. */
export const ThemeCycleButton: React.FC = () => {
  const { choice, setChoice } = useTheme();
  const t = useT();
  const next: ThemeChoice = choice === 'system' ? 'light' : choice === 'light' ? 'dark' : 'system';
  const Icon = choice === 'dark' ? Moon : choice === 'light' ? Sun : Monitor;
  const label = choice === 'dark' ? t('theme.dark') : choice === 'light' ? t('theme.light') : t('theme.system');
  return (
    <button type="button" onClick={() => setChoice(next)} aria-label={`${t('theme.label')}: ${label}`} className="flex flex-col items-center justify-center gap-1 py-2.5 text-[11px] font-semibold text-stone-500 active:text-stone-800 cursor-pointer">
      <span className="flex items-center justify-center w-12 h-7 rounded-full bg-stone-100"><Icon className="w-[18px] h-[18px]" /></span>
      <span>{label}</span>
    </button>
  );
};
