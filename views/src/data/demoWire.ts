/**
 * Read-only hero demo wire. It is deliberately not only construction: the demo
 * also exercises control operators — exact-path modify, index delete and the
 * 0.8.0 rename — so the materialized JSON visibly changes after it is built.
 *
 * Path segments: only `?0` is an index segment; a bare digit segment is a key.
 */
export const DEMO_WIRE: string[] = [
  '>',
  '>meta',
  'name:demo',
  'version:1',
  '.',
  '>users-',
  '>',
  'id:1',
  'name:alice',
  '<',
  '>',
  'id:2',
  'name:bob',
  '<',
  '.',
  '@users>?0',
  'name:alice-v2',
  '.',
  '&users>?1',
  '.',
  '%meta>info',
  '.',
  '>tags-',
  ':alpha',
  ':beta',
];

/** The same wire as one newline-terminated stream — this is what the byte parser consumes. */
export const DEMO_WIRE_TEXT = `${DEMO_WIRE.join('\n')}\n`;
