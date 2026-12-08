import { useLocale } from '../i18n/LocaleContext';
import { LINKS } from '../data/links';
import { Reveal } from './Reveal';

export function ScenariosSection() {
  const { t } = useLocale();

  return (
    <section className="section" id="scenarios">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">{t.scenarios.eyebrow}</p>
          <h2 className="h2">{t.scenarios.title}</h2>
          <p className="lead">{t.scenarios.lead}</p>
        </div>

        <ul className="scn-grid">
          {t.scenarios.items.map((item, index) => (
            <Reveal key={item.title} delay={index * 80}>
              <li className="panel scn-card">
                <span className="scn-no mono">{String(index + 1).padStart(2, '0')}</span>
                <h3 className="h3">{item.title}</h3>
                <p className="muted">{item.when}</p>
                <a
                  className="link link-arrow"
                  href={LINKS[item.hrefKey]}
                  target="_blank"
                  rel="noreferrer"
                >
                  {item.title}
                </a>
              </li>
            </Reveal>
          ))}
        </ul>

        <div className="panel scn-demos">
          <div className="scn-demos-head">
            <h3 className="h3">{t.scenarios.demosTitle}</h3>
            <p className="faint">{t.scenarios.demosNote}</p>
          </div>
          <ul className="demo-list">
            {t.scenarios.demos.map((command) => (
              <li key={command}>
                <code className="mono">{command}</code>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
