import { XaiopByteParser, cloneJson } from '@xuan0104/xaiop/core';

export type ByteStep = {
  /** bytes fed so far */
  offset: number;
  /** materialized tree after this byte */
  json: unknown;
  /** completed `.` phases so far */
  phase: number;
  /** this byte closed a `.` phase */
  closesPhase: boolean;
  error: string | null;
};

/**
 * Feed the wire into the published **byte-level** parser one single byte at a
 * time and snapshot the materialized tree after each byte. Partial lines are
 * buffered by the parser, so nothing is lost between bytes.
 */
export function buildByteSteps(wire: string): ByteStep[] {
  const bytes = new TextEncoder().encode(wire);
  const decoder = new TextDecoder();
  const parser = new XaiopByteParser({ mode: 'addressable' });
  const steps: ByteStep[] = [];
  let phase = 0;
  let lineStart = 0;

  for (let index = 0; index < bytes.length; index += 1) {
    try {
      parser.push(bytes.subarray(index, index + 1));
    } catch (error) {
      steps.push({
        offset: index + 1,
        json: null,
        phase,
        closesPhase: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return steps;
    }

    let closesPhase = false;
    if (bytes[index] === 10) {
      const line = decoder.decode(bytes.subarray(lineStart, index)).trim();
      if (line === '.') {
        phase += 1;
        closesPhase = true;
      }
      lineStart = index + 1;
    }

    steps.push({
      offset: index + 1,
      json: cloneJson(parser.value()),
      phase,
      closesPhase,
      error: null,
    });
  }

  try {
    parser.finish();
  } catch {
    /* a trailing flush error would already have surfaced on push */
  }

  return steps;
}

export function encodeWire(wire: string): Uint8Array {
  return new TextEncoder().encode(wire);
}
