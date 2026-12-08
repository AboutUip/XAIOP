import { useLocale } from '../i18n/LocaleContext';
import { LINKS } from '../data/links';
import { useCopy } from '../lib/useCopy';

export function FinalCta() {
  const { t } = useLocale();
  const { copied, copy } = useCopy();

  return (
    <section className="section cta" id="start">
      <div className="container cta-inner">
        <h2 className="display">{t.cta.title}</h2>

        <button type="button" className="cta-install mono" onClick={() => copy(t.cta.sub)}>
          <span>{t.cta.sub}</span>
          <span className="cta-copy">{copied ? '✓' : '⧉'}</span>
        </button>

        <div className="cta-actions">
          <a className="btn btn-primary" href={LINKS.github} target="_blank" rel="noreferrer">
            {t.cta.primary}
          </a>
          <a className="btn btn-ghost" href={LINKS.docs} target="_blank" rel="noreferrer">
            {t.cta.secondary}
          </a>
        </div>
      </div>
    </section>
  );
}
