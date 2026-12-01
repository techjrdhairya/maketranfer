// Tiny typed i18n layer (no library): dictionaries in en.ts / hi.ts / gu.ts, a useT() hook, persistence in localStorage.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { en, TKey } from './en';
import { hi } from './hi';
import { gu } from './gu';

export type Lang = 'en' | 'hi' | 'gu';
export const LANGS: Array<{ code: Lang; label: string; short: string }> = [
  { code: 'en', label: 'English', short: 'EN' },
  { code: 'hi', label: 'हिन्दी', short: 'हि' },
  { code: 'gu', label: 'ગુજરાતી', short: 'ગુ' },
];

const DICTS: Record<Lang, Partial<Record<TKey, string>>> = { en, hi, gu };
const STORAGE_KEY = 'maketransfer_lang';

export function detectLang(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'en' || saved === 'hi' || saved === 'gu') return saved;
  } catch {}
  const nav = (typeof navigator !== 'undefined' ? navigator.language : 'en').toLowerCase();
  if (nav.startsWith('hi')) return 'hi';
  if (nav.startsWith('gu')) return 'gu';
  return 'en';
}

/** Looks a key up in `lang`, falls back to English, then to the key itself. `{name}` placeholders are filled from vars. */
export function translate(lang: Lang, key: TKey, vars?: Record<string, string | number>): string {
  let s = DICTS[lang]?.[key] ?? en[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

type TFn = (key: TKey, vars?: Record<string, string | number>) => string;
interface Ctx {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: TFn;
}
const I18nContext = createContext<Ctx>({ lang: 'en', setLang: () => {}, t: (k, v) => translate('en', k, v) });

export const LanguageProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [lang, setLangState] = useState<Lang>(detectLang);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try { localStorage.setItem(STORAGE_KEY, l); } catch {}
  }, []);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  const t = useCallback<TFn>((key, vars) => translate(lang, key, vars), [lang]);
  const value = useMemo(() => ({ lang, setLang, t }), [lang, setLang, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export const useT = () => useContext(I18nContext).t;
export const useLang = () => {
  const { lang, setLang } = useContext(I18nContext);
  return { lang, setLang };
};

/** Compact language picker for the header and the mobile nav. */
export const LanguageSwitcher: React.FC<{ className?: string }> = ({ className = '' }) => {
  const { lang, setLang } = useLang();
  const t = useT();
  return (
    <label className={`relative items-center ${className}`}>
      <span className="sr-only">{t('lang.label')}</span>
      <select
        value={lang}
        onChange={(e) => setLang(e.target.value as Lang)}
        aria-label={t('lang.label')}
        className="appearance-none h-9 pl-2.5 pr-6 rounded-xl bg-stone-100 text-stone-700 text-xs font-bold border border-transparent hover:bg-stone-200/80 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 cursor-pointer"
      >
        {LANGS.map((l) => (
          <option key={l.code} value={l.code}>{l.label}</option>
        ))}
      </select>
      <span aria-hidden className="pointer-events-none absolute right-2 text-stone-400 text-[9px]">▾</span>
    </label>
  );
};
