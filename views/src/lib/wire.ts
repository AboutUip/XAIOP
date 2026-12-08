import { LiveXaiopParser, XaiopFragment, cloneJson } from '@xuan0104/xaiop/core';

export type PhaseSnapshot = {
  index: number;
  startLine: number;
  endLine: number;
  json: unknown;
  fragment: string | null;
};

export type WireAnalysis =
  | {
      ok: true;
      json: unknown;
      fragment: string | null;
      phases: PhaseSnapshot[];
      lineCount: number;
    }
  | {
      ok: false;
      message: string;
      line: number | null;
      lineCount: number;
    };

function snapshot(parser: LiveXaiopParser): { json: unknown; fragment: string | null } {
  const value = parser.value();
  if (value instanceof XaiopFragment) {
    return { json: null, fragment: value.notation() };
  }
  return { json: cloneJson(value), fragment: null };
}

/**
 * Feed complete lines into the published incremental parser and take a snapshot at
 * every `.` phase boundary. Nothing is repaired: the first line the parser rejects
 * ends the analysis with its own message and line number.
 */
export function analyzeWire(source: string): WireAnalysis {
  const raw = source.replace(/\r\n?/g, '\n').split('\n');
  if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();

  if (raw.length === 0) {
    return { ok: true, json: null, fragment: null, phases: [], lineCount: 0 };
  }

  const parser = new LiveXaiopParser();
  const phases: PhaseSnapshot[] = [];
  let phaseStart = 1;

  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i];
    try {
      parser.feedLine(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const metaLine = (error as { line?: unknown } | null)?.line;
      return {
        ok: false,
        message,
        line: typeof metaLine === 'number' ? metaLine : i + 1,
        lineCount: raw.length,
      };
    }

    if (line.trim() === '.') {
      const snap = snapshot(parser);
      phases.push({
        index: phases.length + 1,
        startLine: phaseStart,
        endLine: i + 1,
        json: snap.json,
        fragment: snap.fragment,
      });
      phaseStart = i + 2;
    }
  }

  if (phaseStart <= raw.length) {
    const snap = snapshot(parser);
    phases.push({
      index: phases.length + 1,
      startLine: phaseStart,
      endLine: raw.length,
      json: snap.json,
      fragment: snap.fragment,
    });
  }

  const final = snapshot(parser);
  return {
    ok: true,
    json: final.json,
    fragment: final.fragment,
    phases,
    lineCount: raw.length,
  };
}

export function formatJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

const COMPACT_WIDTH = 56;

function renderCompact(value: unknown, depth: number): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  const isArray = Array.isArray(value);
  const entries: [string, unknown][] = isArray
    ? (value as unknown[]).map((item, index) => [String(index), item])
    : Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return isArray ? '[]' : '{}';

  const parts = entries.map(([key, item]) => {
    const rendered = renderCompact(item, depth + 1);
    return isArray ? rendered : `${JSON.stringify(key)}: ${rendered}`;
  });

  const open = isArray ? '[' : '{';
  const close = isArray ? ']' : '}';
  const oneLine = `${open}${parts.join(', ')}${close}`;
  if (oneLine.length <= COMPACT_WIDTH) return oneLine;

  const pad = '  '.repeat(depth + 1);
  const closePad = '  '.repeat(depth);
  return `${open}\n${parts.map((part) => pad + part).join(',\n')}\n${closePad}${close}`;
}

/**
 * Pretty JSON that keeps short objects and arrays on one line, so a whole
 * document stays readable inside a small panel.
 */
export function formatCompactJson(value: unknown): string {
  try {
    return renderCompact(value, 0);
  } catch {
    return formatJson(value);
  }
}
