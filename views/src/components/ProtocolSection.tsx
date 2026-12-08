import { useLocale } from '../i18n/LocaleContext';
import { LINKS } from '../data/links';
import { OPERATOR_GROUPS } from '../data/operators';

export function ProtocolSection() {
  const { t, locale } = useLocale();

  return (
    <section className="section" id="protocol">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">{t.protocol.eyebrow}</p>
          <h2 className="h2">{t.protocol.title}</h2>
          <p className="lead">{t.protocol.lead}</p>
        </div>

        <div className="proto-docs">
          {t.protocol.docs.map((doc) => (
            <a
              key={doc.label}
              className="panel proto-doc"
              href={LINKS[doc.hrefKey]}
              target="_blank"
              rel="noreferrer"
            >
              <span className="mono proto-doc-name">{doc.label}</span>
              <span className="muted">{doc.note}</span>
            </a>
          ))}
        </div>

        <h3 className="h3 proto-sub">{t.protocol.operatorsTitle}</h3>
        <p className="muted proto-sublead">{t.protocol.operatorsLead}</p>

        <div className="ops-groups">
          {OPERATOR_GROUPS.map((group, groupIndex) => (
            <div className="ops-group" key={group.id}>
              <div className="ops-group-head">
                <span className="mono ops-group-no">
                  {String(groupIndex + 1).padStart(2, '0')}
                </span>
                <h4 className="ops-group-title">{group.title[locale]}</h4>
              </div>
              <ul className="ops-grid">
                {group.items.map((op) => (
                  <li className="panel op-card" key={op.line}>
                    <code className="op-line">{op.line}</code>
                    <p className="muted">{locale === 'zh' ? op.zh : op.en}</p>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <p className="proto-note muted">{t.protocol.segmentNote}</p>
        <p className="proto-note muted">{t.protocol.addressNote}</p>

        <div className="proto-rules">
          <h3 className="h3">{t.protocol.rulesTitle}</h3>
          <ul className="rule-list">
            {t.protocol.rules.map((rule, index) => (
              <li key={index}>
                <span className="rule-no mono">{String(index + 1).padStart(2, '0')}</span>
                <p>{rule}</p>
              </li>
            ))}
          </ul>
        </div>

        <a className="link link-arrow" href={LINKS.protocol} target="_blank" rel="noreferrer">
          {t.protocol.link}
        </a>
      </div>
    </section>
  );
}
