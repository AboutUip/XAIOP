import { useEffect, useMemo, useState } from 'react';
import { PROTOCOL_VERSION, SDK_VERSION } from '@xuan0104/xaiop/core';
import { useLocale } from '../i18n/LocaleContext';
import { DEFAULT_EXAMPLE, EXAMPLES } from '../data/examples';
import { analyzeWire, formatJson } from '../lib/wire';

type Tab = 'json' | 'phases';

export function Playground() {
  const { t } = useLocale();
  const [preset, setPreset] = useState<string>(DEFAULT_EXAMPLE);
  const [source, setSource] = useState<string>(EXAMPLES[DEFAULT_EXAMPLE]);
  const [playing, setPlaying] = useState(false);
  const [step, setStep] = useState(0);
  const [tab, setTab] = useState<Tab>('json');

  const lines = useMemo(() => {
    const raw = source.replace(/\r\n?/g, '\n').split('\n');
    if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
    return raw;
  }, [source]);

  const shownSource = playing ? lines.slice(0, step).join('\n') : source;
  const analysis = useMemo(() => analyzeWire(shownSource), [shownSource]);

  useEffect(() => {
    if (!playing) return;
    if (step >= lines.length) {
      const id = window.setTimeout(() => {
        setPlaying(false);
        setStep(0);
      }, 1500);
      return () => window.clearTimeout(id);
    }
    const id = window.setTimeout(() => setStep((current) => current + 1), 420);
    return () => window.clearTimeout(id);
  }, [playing, step, lines.length]);

  const selectPreset = (id: string) => {
    setPreset(id);
    setSource(EXAMPLES[id]);
    setPlaying(false);
    setStep(0);
  };

  const reset = () => {
    setSource(EXAMPLES[preset]);
    setPlaying(false);
    setStep(0);
  };

  const play = () => {
    setTab('json');
    setStep(1);
    setPlaying(true);
  };

  const stop = () => {
    setPlaying(false);
    setStep(0);
  };

  const phaseCount = analysis.ok ? analysis.phases.length : 0;
  const lineCount = analysis.ok ? analysis.lineCount : lines.length;

  return (
    <section className="section" id="playground">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">{t.playground.eyebrow}</p>
          <h2 className="h2">{t.playground.title}</h2>
          <p className="lead">{t.playground.lead}</p>
        </div>

        <div className="pg-toolbar">
          <div className="pg-presets" role="tablist" aria-label={t.playground.presetsLabel}>
            {t.playground.presets.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={preset === item.id}
                className={`chip pg-preset${preset === item.id ? ' is-active' : ''}`}
                onClick={() => selectPreset(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="pg-actions">
            {playing ? (
              <button type="button" className="btn btn-ghost btn-sm" onClick={stop}>
                {t.playground.stop}
              </button>
            ) : (
              <button type="button" className="btn btn-ghost btn-sm" onClick={play}>
                {t.playground.play}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" onClick={reset}>
              {t.playground.reset}
            </button>
          </div>
        </div>

        <div className="pg-grid">
          <div className="panel pg-pane">
            <div className="pg-head">
              <span className="demo-label">{t.playground.wire}</span>
              <span className="pg-meta mono">
                {lineCount} {t.playground.stats.lines}
              </span>
            </div>

            {playing ? (
              <ol className="wire-lines pg-lines">
                {lines.map((line, index) => (
                  <li
                    key={index}
                    className={[
                      'wire-line',
                      index < step ? 'is-shown' : '',
                      index === step - 1 ? 'is-current' : '',
                      line.trim() === '.' ? 'is-phase' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <span className="wire-no">{index + 1}</span>
                    <code>{line}</code>
                  </li>
                ))}
              </ol>
            ) : (
              <textarea
                className="pg-editor mono"
                value={source}
                spellCheck={false}
                wrap="off"
                autoCapitalize="off"
                autoCorrect="off"
                aria-label={t.playground.wire}
                onChange={(event) => setSource(event.target.value)}
              />
            )}
          </div>

          <div className="panel pg-pane">
            <div className="pg-head">
              <div className="pg-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'json'}
                  className={`pg-tab${tab === 'json' ? ' is-active' : ''}`}
                  onClick={() => setTab('json')}
                >
                  {t.playground.json}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'phases'}
                  className={`pg-tab${tab === 'phases' ? ' is-active' : ''}`}
                  onClick={() => setTab('phases')}
                >
                  {t.playground.phases}
                  <span className="pg-count">{phaseCount}</span>
                </button>
              </div>
              <span className="pg-meta mono">
                {t.playground.stats.protocol} {PROTOCOL_VERSION} · {t.playground.stats.sdk}{' '}
                {SDK_VERSION}
              </span>
            </div>

            <div className="pg-body">
              {!analysis.ok ? (
                <div className="pg-error">
                  <p className="pg-error-title">{t.playground.errorTitle}</p>
                  <p className="pg-error-msg mono">{analysis.message}</p>
                  {analysis.line !== null && lines[analysis.line - 1] !== undefined ? (
                    <pre className="pg-error-line mono">{lines[analysis.line - 1]}</pre>
                  ) : null}
                  <p className="pg-error-hint">{t.playground.errorHint}</p>
                </div>
              ) : analysis.lineCount === 0 ? (
                <p className="pg-empty faint">{t.playground.empty}</p>
              ) : tab === 'json' ? (
                analysis.fragment ? (
                  <div className="pg-fragment">
                    <p className="muted">{t.playground.fragmentNote}</p>
                    <pre className="json-out">{analysis.fragment}</pre>
                  </div>
                ) : (
                  <pre className="json-out">{formatJson(analysis.json)}</pre>
                )
              ) : (
                <div className="pg-phases">
                  {analysis.phases.map((phase) => (
                    <details
                      key={phase.index}
                      className="pg-phase"
                      open={phase.index === analysis.phases.length}
                    >
                      <summary>
                        <span className="mono">
                          {t.playground.phases} {phase.index}
                        </span>
                        <span className="faint mono">
                          {phase.startLine}–{phase.endLine}
                        </span>
                      </summary>
                      <pre className="json-out">
                        {phase.fragment ? phase.fragment : formatJson(phase.json)}
                      </pre>
                    </details>
                  ))}
                  <p className="pg-phase-caption faint">{t.playground.phaseCaption}</p>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
