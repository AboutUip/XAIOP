import { useLocale } from '../i18n/LocaleContext';
import { Reveal } from './Reveal';

export function NotSection() {
  const { t } = useLocale();

  return (
    <section className="section section-tight" id="not">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">{t.not.eyebrow}</p>
          <h2 className="h2">{t.not.title}</h2>
        </div>

        <ul className="not-grid">
          {t.not.items.map((item, index) => (
            <Reveal key={index} delay={index * 60}>
              <li className="not-item">
                <span className="not-mark" aria-hidden="true" />
                <p>{item}</p>
              </li>
            </Reveal>
          ))}
        </ul>
      </div>
    </section>
  );
}
