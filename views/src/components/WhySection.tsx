import { useLocale } from '../i18n/LocaleContext';
import { Reveal } from './Reveal';

export function WhySection() {
  const { t } = useLocale();

  return (
    <section className="section" id="why">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">{t.why.eyebrow}</p>
          <h2 className="h2">{t.why.title}</h2>
          <p className="lead">{t.why.lead}</p>
        </div>

        <div className="why-table">
          <div className="why-head">
            <span className="faint">{t.why.badLabel}</span>
            <span className="faint">{t.why.goodLabel}</span>
          </div>
          {t.why.rows.map((row, index) => (
            <Reveal key={index} delay={index * 70}>
              <div className="why-row">
                <p className="why-bad">{row.bad}</p>
                <p className="why-good">{row.good}</p>
              </div>
            </Reveal>
          ))}
        </div>

        <p className="why-note muted">{t.why.note}</p>
      </div>
    </section>
  );
}
