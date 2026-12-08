import { useLocale } from '../i18n/LocaleContext';
import { LINKS } from '../data/links';
import { Reveal } from './Reveal';

export function VersionsSection() {
  const { t } = useLocale();

  return (
    <section className="section section-tight" id="versions">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">{t.versions.eyebrow}</p>
          <h2 className="h2">{t.versions.title}</h2>
        </div>

        <ul className="ver-grid">
          {t.versions.stats.map((stat, index) => (
            <Reveal key={stat.label} delay={index * 80}>
              <li className="ver-item">
                <span className="ver-value">{stat.value}</span>
                <span className="ver-label">{stat.label}</span>
                <span className="faint">{stat.note}</span>
              </li>
            </Reveal>
          ))}
        </ul>

        <p className="muted ver-note">{t.versions.note}</p>
        <a className="link link-arrow" href={LINKS.releases} target="_blank" rel="noreferrer">
          {t.versions.link}
        </a>
      </div>
    </section>
  );
}
