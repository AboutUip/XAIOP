import { useRef } from 'react';
import { useLocale } from '../i18n/LocaleContext';
import { LINKS } from '../data/links';
import { DemoPanel } from './DemoPanel';

export function Hero() {
  const { t } = useLocale();
  const slotRef = useRef<HTMLDivElement | null>(null);

  return (
    <section className="hero" id="top">
      <div className="container hero-inner">
        <p className="eyebrow hero-eyebrow">{t.hero.eyebrow}</p>
        <h1 className="wordmark">{t.hero.wordmark}</h1>
        <p className="hero-tagline">{t.hero.tagline}</p>
        <p className="lead hero-sub">{t.hero.sub}</p>

        <div className="hero-actions">
          <a className="btn btn-primary" href="#playground">
            {t.hero.primary}
          </a>
          <a className="btn btn-ghost" href={LINKS.github} target="_blank" rel="noreferrer">
            {t.hero.secondary}
          </a>
        </div>

        {/* the demo panel is fixed and glides onto this slot */}
        <div className="hero-demo-slot" ref={slotRef} aria-hidden="true" />

        <p className="demo-caption faint">{t.hero.demoCaption}</p>

        <a className="scroll-hint" href="#why">
          <span className="scroll-mouse" aria-hidden="true" />
          {t.hero.scroll}
        </a>
      </div>

      <DemoPanel slotRef={slotRef} />
    </section>
  );
}
