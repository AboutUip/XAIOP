import type { CSSProperties } from 'react';
import { useLocale } from '../i18n/LocaleContext';
import { useScrollProgress } from '../lib/useReveal';

const ROWS = {
  zh: [
    { text: 'cursor · phase · materialize · later-wins', speed: -160, className: 'bd-row-1' },
    { text: '游标构造 · 相位 · 物化 · 确定性解析', speed: 220, className: 'bd-row-2' },
    { text: '>name-   .   <   @path   !path   &path   ?2', speed: -110, className: 'bd-row-3' },
  ],
  en: [
    { text: 'cursor · phase · materialize · later-wins', speed: -160, className: 'bd-row-1' },
    { text: 'construction · phases · snapshots · no silent repair', speed: 220, className: 'bd-row-2' },
    { text: '>name-   .   <   @path   !path   &path   ?2', speed: -110, className: 'bd-row-3' },
  ],
} as const;

export function Backdrop() {
  const { locale } = useLocale();
  const progress = useScrollProgress();
  const rows = ROWS[locale];

  return (
    <div className="backdrop" aria-hidden="true">
      <div className="bd-glow" />
      <div className="bd-grid" />

      <div className="bd-rows" style={{ '--scroll': progress } as CSSProperties}>
        {rows.map((row) => (
          <div
            key={row.className}
            className={`bd-row ${row.className}`}
            style={{ '--shift': `${row.speed}px` } as CSSProperties}
          >
            <span>{row.text}</span>
            <span>{row.text}</span>
          </div>
        ))}
      </div>

      <div className="bd-shapes">
        <span className="shape shape-tri shape-1" />
        <span className="shape shape-sq shape-2" />
        <span className="shape shape-tri shape-3" />
        <span className="shape shape-ring shape-4" />
        <span className="shape shape-sq shape-5" />
      </div>
    </div>
  );
}
