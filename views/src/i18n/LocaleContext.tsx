import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { content, type Content, type Locale } from './content';

type LocaleContextValue = {
  locale: Locale;
  t: Content;
  setLocale: (locale: Locale) => void;
  toggle: () => void;
};

const LocaleContext = createContext<LocaleContextValue | null>(null);

const STORAGE_KEY = 'xaiop-site-locale';

function detect(): Locale {
  if (typeof navigator === 'undefined') return 'zh';
  return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === 'zh' || saved === 'en') return saved;
    } catch {
      /* storage unavailable */
    }
    return detect();
  });

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.title = content[locale].meta.title;
    const description = document.querySelector('meta[name="description"]');
    if (description) description.setAttribute('content', content[locale].meta.description);
    try {
      window.localStorage.setItem(STORAGE_KEY, locale);
    } catch {
      /* storage unavailable */
    }
  }, [locale]);

  const setLocale = useCallback((next: Locale) => setLocaleState(next), []);
  const toggle = useCallback(
    () => setLocaleState((current) => (current === 'zh' ? 'en' : 'zh')),
    [],
  );

  const value = useMemo<LocaleContextValue>(
    () => ({ locale, t: content[locale], setLocale, toggle }),
    [locale, setLocale, toggle],
  );

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export function useLocale(): LocaleContextValue {
  const ctx = useContext(LocaleContext);
  if (!ctx) throw new Error('useLocale must be used inside <LocaleProvider>');
  return ctx;
}
