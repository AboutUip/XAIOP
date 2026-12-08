/**
 * Playground presets. Every preset except `broken` must parse cleanly under
 * protocol 0.8.0; `broken` must fail on its last line (a bare Label).
 */
export const EXAMPLES: Record<string, string> = {
  basic: [
    '>',
    '>meta',
    'name:demo',
    'version:1',
    '.',
    '>tags-',
    ':alpha',
    ':beta',
    '.',
    '>users-',
    '>',
    'id:1',
    'name:alice',
    '<',
  ].join('\n'),

  phases: [
    '>',
    '>title',
    'text:Hello',
    '.',
    '>items-',
    '>',
    'id:1',
    'qty:2',
    '<',
    '>',
    'id:2',
    'qty:5',
    '<',
    '.',
    '>total',
    'amount:7',
  ].join('\n'),

  keyed: [
    '>',
    '>orders',
    '>A1',
    'status:pending',
    '<',
    '>A2',
    'status:paid',
    '<',
    '.',
    '@orders>A2',
    'status:shipped',
  ].join('\n'),

  ops: [
    '>',
    '>list-',
    ">'a",
    'name:first',
    '<',
    ">'b",
    'name:second',
    '<',
    '.',
    '@list',
    "+1'c",
    'name:inserted',
    '<',
    '.',
    '%list>items',
  ].join('\n'),

  broken: ['>', '>meta', 'name:demo', '.', '>tags-', 'alpha'].join('\n'),
};

export const DEFAULT_EXAMPLE = 'basic';
