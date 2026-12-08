import { useLocale } from '../i18n/LocaleContext';
import { LINKS } from '../data/links';
import { Reveal } from './Reveal';

export function ResearchSection() {
  const { t } = useLocale();

  return (
    <section className="section section-tight" id="research">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">{t.research.eyebrow}</p>
          <h2 className="h2">{t.research.title}</h2>
        </div>

        <Reveal>
          <article className="panel paper-card">
            <h3 className="h3">{t.research.paperTitle}</h3>
            <p className="muted">{t.research.paperNote}</p>
            <div className="paper-links">
              {t.research.links.map((link) => (
                <a
                  key={link.hrefKey}
                  className="link link-arrow"
                  href={LINKS[link.hrefKey]}
                  target="_blank"
                  rel="noreferrer"
                >
                  {link.label}
                </a>
              ))}
            </div>
          </article>
        </Reveal>
      </div>
    </section>
  );
}
