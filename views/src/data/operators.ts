export type OperatorItem = {
  line: string;
  zh: string;
  en: string;
};

export type OperatorGroup = {
  id: string;
  title: { zh: string; en: string };
  items: OperatorItem[];
};

/**
 * The complete line grammar of protocol package 0.8.0: the lines sealed in 0.7.0
 * keep their meaning, and 0.8.0 adds one closed set on top.
 * Sources: docs/protocol/syntax.md §3 · docs/protocol-0.8/syntax.md §3–§4 ·
 * docs/protocol-0.8/hierarchy.md §4.
 */
export const OPERATOR_GROUPS: OperatorGroup[] = [
  {
    id: 'structure',
    title: { zh: '结构 · 进入与回退', en: 'Structure · enter and leave' },
    items: [
      {
        line: '>',
        zh: '匿名对象：打开根 / 新建数组元素 / 重入当前对象',
        en: 'anonymous object: open root / new array element / re-enter the current object',
      },
      {
        line: '>name',
        zh: '在当前游标创建或进入具名子节点（不产生外层匿名包装）',
        en: 'create or enter a named child at the cursor (no outer anonymous wrap)',
      },
      {
        line: '>name-',
        zh: '创建或重入具名数组；已是数组则追加元素',
        en: 'create or re-enter a named array; appends when it already is one',
      },
      {
        line: '-',
        zh: '创建或进入匿名数组（或作为下一个元素嵌套数组）',
        en: 'create or enter an anonymous array (or a nested array as next element)',
      },
      { line: '<', zh: '回退一层；在根上是语法错误', en: 'pop one level; illegal at the root' },
      {
        line: '<name',
        zh: '回退一层，然后创建或进入 name',
        en: 'pop one level, then create or enter name',
      },
    ],
  },
  {
    id: 'content',
    title: { zh: '内容', en: 'Content' },
    items: [
      {
        line: 'key:value',
        zh: '当前对象的属性；按第一个 : 切分',
        en: 'a property of the current object; splits on the first :',
      },
      { line: ':value', zh: '标量 / 匿名值', en: 'scalar / anonymous value' },
    ],
  },
  {
    id: 'phase',
    title: { zh: '相位', en: 'Phase' },
    items: [
      {
        line: '.',
        zh: '游标重置回根，并离开广播 —— 这就是可消费相位的边界',
        en: 'reset the cursor to the root and leave broadcast — the consumable phase boundary',
      },
    ],
  },
  {
    id: 'path',
    title: { zh: '路径定位', en: 'Path addressing' },
    items: [
      { line: '=path', zh: '模糊定位（第一个匹配）', en: 'fuzzy locate (first match)' },
      {
        line: '@path',
        zh: '自根精确路径；缺失的对象段会被创建',
        en: 'exact path from the root; missing object segments are created',
      },
      { line: '!path', zh: '广播到所有同名路径片段', en: 'broadcast to every matching path fragment' },
    ],
  },
  {
    id: 'select',
    title: { zh: '数组内选择', en: 'Array-local select' },
    items: [
      { line: '?2', zh: '索引选择；?0 是索引 0，?01 非法', en: 'index select; ?0 is index 0, ?01 is illegal' },
      { line: '?id:值', zh: '字段谓词', en: 'field predicate' },
      { line: '?*', zh: '广播到每个元素', en: 'broadcast over every element' },
      { line: '?*k:v', zh: '广播到匹配的元素', en: 'broadcast over matching elements' },
    ],
  },
  {
    id: 'delete',
    title: { zh: '删除', en: 'Delete' },
    items: [
      {
        line: '&path',
        zh: '删除最深目标；自根绝对路径，游标不动',
        en: 'delete the deepest target; absolute from the root, cursor stays',
      },
      {
        line: '&',
        zh: '删除当前数组元素，并落在父数组上',
        en: 'delete the current array element and land on the parent array',
      },
    ],
  },
  {
    id: 'annotation',
    title: { zh: '自定义注解传输', en: 'Custom annotation transmission' },
    items: [
      {
        line: '#…',
        zh: '独立行；协议不解释 # 之后的文本，对游标与树没有影响',
        en: 'standalone line; the protocol does not interpret the text after #, no cursor or tree effect',
      },
    ],
  },
  {
    id: 'v08',
    title: { zh: '0.8.0 新增 · 封闭集', en: 'Added in 0.8.0 · closed set' },
    items: [
      {
        line: "+n / +n'addr",
        zh: '在索引 n 插入空对象；n 等于长度即追加',
        en: 'insert an empty object at index n; n equal to the length appends',
      },
      {
        line: ">'addr",
        zh: '在数组末尾追加空对象并绑定元素地址',
        en: 'append an empty object to the array and bind an element address',
      },
      {
        line: "'addr value",
        zh: '在数组末尾追加标量并绑定元素地址',
        en: 'append a scalar to the array and bind an element address',
      },
      { line: '~src>>dst', zh: '按绝对路径移动一个值', en: 'move a value along absolute paths' },
      { line: '^src>>dst', zh: '按绝对路径深拷贝一个值', en: 'deep-copy a value along absolute paths' },
      { line: '%old>new', zh: '重命名当前对象上的键', en: 'rename a key on the current object' },
      {
        line: '?-1',
        zh: '进入最后一个元素（唯一允许的负索引）',
        en: 'enter the last element (the only negative index)',
      },
      { line: '?a..b', zh: '闭区间索引，广播', en: 'closed index range, broadcast' },
      { line: "?'addr", zh: '进入绑定了该地址的元素', en: 'enter the element bound to that address' },
    ],
  },
];
