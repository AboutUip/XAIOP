import { useState } from 'react';
import { useLocale } from '../i18n/LocaleContext';
import { LINKS } from '../data/links';
import { SDKS } from '../data/sdks';
import { useCopy } from '../lib/useCopy';

export function SdkSection() {
  const { t } = useLocale();
  const [active, setActive] = useState(SDKS[0].id);
  const { copied, copy } = useCopy();
  const sdk = SDKS.find((item) => item.id === active) ?? SDKS[0];

  return (
    <section className="section" id="sdk">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">{t.sdk.eyebrow}</p>
          <h2 className="h2">{t.sdk.title}</h2>
          <p className="lead">{t.sdk.lead}</p>
        </div>

        <div className="sdk-tabs" role="tablist">
          {SDKS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={item.id === active}
              className={`sdk-tab${item.id === active ? ' is-active' : ''}`}
              onClick={() => setActive(item.id)}
            >
              <span>{item.label}</span>
              <span className="sdk-ver mono">{item.version}</span>
            </button>
          ))}
        </div>

        <div className="sdk-grid">
          <div className="panel sdk-pane">
            <div className="pg-head">
              <span className="demo-label">{t.sdk.install}</span>
              <button type="button" className="copy-btn" onClick={() => copy(sdk.install)}>
                {copied ? t.sdk.copied : t.sdk.copy}
              </button>
            </div>
            <pre className="code-block mono">{sdk.install}</pre>
            <a className="link link-arrow sdk-registry" href={sdk.registry.href} target="_blank" rel="noreferrer">
              {sdk.registry.label}
            </a>
          </div>

          <div className="panel sdk-pane">
            <div className="pg-head">
              <span className="demo-label">{t.sdk.firstCall}</span>
            </div>
            <pre className="code-block mono">{sdk.code}</pre>
          </div>
        </div>

        <div className="sdk-extra">
          <div className="sdk-entries">
            <h3 className="h3">{t.sdk.entriesTitle}</h3>
            <ul className="entry-list">
              {t.sdk.entries.map((entry) => (
                <li key={entry.name}>
                  <code className="mono entry-name">{entry.name}</code>
                  <span className="muted">{entry.note}</span>
                </li>
              ))}
            </ul>
            <p className="faint sdk-nobrowser">{t.sdk.noBrowser}</p>
          </div>

          <div className="sdk-caps">
            <h3 className="h3">{t.sdk.capsTitle}</h3>
            <ul className="cap-list">
              {t.sdk.caps.map((cap) => (
                <li key={cap} className="chip">
                  {cap}
                </li>
              ))}
            </ul>
            <a className="link link-arrow" href={LINKS.sdkApi} target="_blank" rel="noreferrer">
              {t.sdk.link}
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}
