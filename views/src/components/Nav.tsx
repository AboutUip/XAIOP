import { useEffect, useState } from 'react';
import { useLocale } from '../i18n/LocaleContext';
import { LINKS } from '../data/links';

export function Nav() {
  const { t, toggle } = useLocale();
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 12);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  return (
    <header className={`nav${scrolled ? ' is-scrolled' : ''}`}>
      <div className="container nav-inner">
        <a className="brand" href="#top">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={26} height={26} />
          <span>XAIOP</span>
        </a>

        <nav className="nav-links" aria-label="sections">
          <a href="#protocol">{t.nav.protocol}</a>
          <a href="#sdk">{t.nav.sdk}</a>
          <a href="#scenarios">{t.nav.scenarios}</a>
          <a href="#research">{t.nav.research}</a>
        </nav>

        <div className="nav-actions">
          <button type="button" className="lang" onClick={toggle} title={t.nav.langTitle}>
            {t.nav.lang}
          </button>
          <a className="nav-gh" href={LINKS.github} target="_blank" rel="noreferrer">
            {t.nav.github}
          </a>
          <a className="btn btn-primary btn-sm" href="#playground">
            {t.nav.cta}
          </a>
        </div>
      </div>
    </header>
  );
}
