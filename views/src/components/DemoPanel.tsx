import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale } from '../i18n/LocaleContext';
import { DEMO_WIRE_TEXT } from '../data/demoWire';
import { buildByteSteps, encodeWire } from '../lib/byteWire';
import { formatCompactJson } from '../lib/wire';

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
const lerp = (from: number, to: number, t: number) => from + (to - from) * t;
const easeInOut = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

/** scroll distance over which the panel leaves its hero slot and docks */
const DOCK_TRAVEL = 340;
/** one byte per tick */
const BYTE_MS = 64;
const END_PAUSE = 3600;

const hexOf = (byte: number) => byte.toString(16).padStart(2, '0');

function asciiOf(byte: number): { text: string; kind: 'plain' | 'nl' | 'other' } {
  if (byte === 10) return { text: '␊', kind: 'nl' };
  if (byte === 13) return { text: '␍', kind: 'nl' };
  if (byte >= 32 && byte <= 126) return { text: String.fromCharCode(byte), kind: 'plain' };
  return { text: '·', kind: 'other' };
}

type DemoPanelProps = {
  slotRef: RefObject<HTMLDivElement | null>;
};

export function DemoPanel({ slotRef }: DemoPanelProps) {
  const { t } = useLocale();
  const bytes = useMemo(() => encodeWire(DEMO_WIRE_TEXT), []);
  const steps = useMemo(() => buildByteSteps(DEMO_WIRE_TEXT), []);
  const [step, setStep] = useState(0);
  const [bytesPerRow, setBytesPerRow] = useState(16);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const hexRef = useRef<HTMLDivElement | null>(null);
  const jsonRef = useRef<HTMLPreElement | null>(null);

  const reducedMotion = useMemo(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    [],
  );

  // byte-by-byte playback: build → modify → delete → rename → append, then replay
  useEffect(() => {
    if (reducedMotion) {
      setStep(bytes.length);
      return;
    }
    const atEnd = step >= bytes.length;
    const id = window.setTimeout(
      () => setStep(atEnd ? 0 : step + 1),
      atEnd ? END_PAUSE : BYTE_MS,
    );
    return () => window.clearTimeout(id);
  }, [step, reducedMotion, bytes.length]);

  // hex rows adapt to the available width, so the panel can be any size
  useEffect(() => {
    const el = hexRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      setBytesPerRow(width >= 560 ? 16 : width >= 420 ? 12 : width >= 300 ? 8 : 4);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const typingRef = useRef(false);
  const prevJsonRef = useRef('');

  const pinToBottom = () => {
    if (hexRef.current) hexRef.current.scrollTop = hexRef.current.scrollHeight;
    const json = jsonRef.current;
    // follow the newest bytes while streaming; show the finished result from the top at rest
    if (json) json.scrollTop = typingRef.current ? json.scrollHeight : 0;
  };

  useEffect(pinToBottom, [step]);

  // geometry: sit exactly on the hero slot, then glide to a docked corner as the page scrolls
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    let raf = 0;

    const apply = () => {
      raf = 0;
      const slot = slotRef.current;
      if (!slot) return;
      const rect = slot.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const narrow = vw < 560;
      const margin = narrow ? 8 : 16;
      const dockWidth = Math.min(narrow ? vw - margin * 2 : 560, vw - margin * 2);
      const dockHeight = Math.min(Math.round(vh * (narrow ? 0.4 : 0.42)), 340);
      const dockLeft = vw - dockWidth - margin;
      const dockTop = vh - dockHeight - margin;

      const progress = clamp(window.scrollY / DOCK_TRAVEL, 0, 1);
      const eased = easeInOut(progress);
      const width = lerp(rect.width, dockWidth, eased);

      panel.style.left = `${lerp(rect.left, dockLeft, eased)}px`;
      panel.style.top = `${lerp(rect.top, dockTop, eased)}px`;
      panel.style.width = `${width}px`;
      panel.style.height = `${lerp(rect.height, dockHeight, eased)}px`;
      panel.style.setProperty('--dock', eased.toFixed(3));
      panel.classList.toggle('is-docked', eased > 0.02);
      panel.classList.toggle('is-stacked', width < 700);

      pinToBottom();
    };

    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(apply);
    };

    apply();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [slotRef]);

  const current = step > 0 ? steps[step - 1] : null;

  // byte indices grouped by wire line, so rows break at the protocol's own newlines
  const segments = useMemo(() => {
    const out: number[][] = [];
    let current: number[] = [];
    for (let index = 0; index < bytes.length; index += 1) {
      current.push(index);
      if (bytes[index] === 10) {
        out.push(current);
        current = [];
      }
    }
    if (current.length) out.push(current);
    return out;
  }, [bytes]);

  const rows = useMemo(() => {
    const out: { start: number; items: number[] }[] = [];
    for (const segment of segments) {
      for (let offset = 0; offset < segment.length; offset += bytesPerRow) {
        const chunk = segment.slice(offset, offset + bytesPerRow);
        const items = chunk.filter((index) => index < step).map((index) => bytes[index]);
        if (items.length) out.push({ start: chunk[0], items });
      }
    }
    return out;
  }, [segments, bytesPerRow, step, bytes]);

  // always a complete, valid JSON document — never a truncated prefix
  const jsonText =
    current && current.json !== null && current.json !== undefined
      ? formatCompactJson(current.json)
      : '';

  // highlight whatever this byte just materialized
  const previous = prevJsonRef.current;
  let common = 0;
  const limit = Math.min(previous.length, jsonText.length);
  while (common < limit && previous[common] === jsonText[common]) common += 1;

  useEffect(() => {
    prevJsonRef.current = jsonText;
  }, [jsonText]);

  const typing = step < bytes.length;
  typingRef.current = typing;

  return (
    <div className="demo-panel panel" ref={panelRef}>
      <div className="demo-panel-head">
        <span className="demo-mode">{t.hero.demoMode}</span>
        <span className="demo-stats mono">
          {t.hero.demoPhase} {current?.phase ?? 0} · {step}/{bytes.length} B
        </span>
        <button type="button" className="demo-replay" onClick={() => setStep(0)}>
          {t.hero.replay}
        </button>
      </div>

      <div className="demo-panel-body">
        <div className="demo-col">
          <div className="demo-col-head">
            <span>{t.hero.demoWire}</span>
          </div>
          <div className="hex" ref={hexRef}>
            {rows.map((row) => (
              <div className="hex-row" key={row.start}>
                <span className="hex-off">{row.start.toString(16).padStart(6, '0')}</span>
                <span className="hex-bytes">
                  {row.items.map((byte, index) => {
                    const absolute = row.start + index;
                    return (
                      <span
                        key={absolute}
                        className={`hex-byte${absolute === step - 1 ? ' is-current' : ''}`}
                      >
                        {hexOf(byte)}
                      </span>
                    );
                  })}
                </span>
                <span className="hex-ascii">
                  {row.items.map((byte, index) => {
                    const absolute = row.start + index;
                    const ascii = asciiOf(byte);
                    return (
                      <span
                        key={absolute}
                        className={`hex-char is-${ascii.kind}${
                          absolute === step - 1 ? ' is-current' : ''
                        }`}
                      >
                        {ascii.text}
                      </span>
                    );
                  })}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="demo-col">
          <div className="demo-col-head">
            <span>{t.hero.demoJson}</span>
            {jsonText ? <span className="demo-valid">✓ {t.hero.demoValid}</span> : null}
          </div>
          <pre className="json-out" ref={jsonRef}>
            {current?.error ? (
              current.error
            ) : (
              <>
                <span>{jsonText.slice(0, common)}</span>
                <span className="json-new">{jsonText.slice(common)}</span>
              </>
            )}
          </pre>
        </div>
      </div>
    </div>
  );
}
