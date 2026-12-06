/**
 * Protocol 0.8 line generator.
 *
 * Statements and changes reduce to ordered ops, then {@link compileOps}
 * writes the wire. The generator does not diff trees, assign addresses,
 * or merge. Scalar bytes come from the same formatters as `encodeSync`.
 * `symbolKeys` is the only option and defaults off.
 */

import {
  assertKey,
  formatContent,
  formatJsonPath,
  formatScalarElement,
  isPlainObject,
  XaiopEncodeError,
} from "./encode.js";
import { encodeWireLabel } from "./label-escape.js";

/** Named operation kinds. Statement and change verbs reduce to these. */
export const OP_KIND = Object.freeze({
  APPEND: "append",
  INSERT_AT: "insert_at",
  UPDATE: "update",
  DELETE: "delete",
  RENAME: "rename",
  MOVE: "move",
  COPY: "copy",
  SELECT: "select",
});

/** JSON scalar. An omitted slot is no value; JSON null is `null`, not absence. */
export type JsonSlot = null | boolean | number | string;

/** One path segment. A key stays a key. An index is `?n`. An address is `'addr`. */
export type XaiopSegment =
  | { kind: "key"; key: string }
  | { kind: "index"; index: number }
  | { kind: "address"; address: string };

/** Array selection written after the cursor is on that array. */
export type XaiopSelect =
  | { kind: "index"; index: number }
  | { kind: "range"; start: number; end: number }
  | { kind: "last" }
  | { kind: "address"; address: string }
  | { kind: "field"; key: string; value: JsonSlot };

/**
 * Payload. Exactly one of `scalar`, `object`, or `array`.
 * Object fields are an ordered table.
 */
export type XaiopElement =
  | { scalar: JsonSlot }
  | { object: Array<{ key: string; value: XaiopElement }> }
  | { array: XaiopElement[] };

/** One line-level operation. */
export type XaiopOp = {
  op: string;
  path?: XaiopSegment[];
  to?: XaiopSegment[];
  select?: XaiopSelect | null;
  address?: string | null;
  index?: number;
  old?: string;
  new?: string;
  value?: XaiopElement | null;
};

/** Structured statement. `insert` appends; `insert_at` inserts an object by index. */
export type XaiopStatement = {
  verb:
    | "insert"
    | "insert_at"
    | "update"
    | "delete"
    | "rename"
    | "move"
    | "copy"
    | "select";
  path?: XaiopSegment[];
  to?: XaiopSegment[];
  select?: XaiopSelect | null;
  address?: string | null;
  index?: number;
  old?: string;
  new?: string;
  value?: XaiopElement | null;
};

/**
 * Ordered change record. `append` appends; `insert` inserts an object by index;
 * `set` updates.
 */
export type XaiopChange = {
  verb: "append" | "insert" | "set" | "delete" | "rename" | "move" | "copy";
  path?: XaiopSegment[];
  to?: XaiopSegment[];
  select?: XaiopSelect | null;
  address?: string | null;
  index?: number;
  old?: string;
  new?: string;
  value?: XaiopElement | null;
};

/** @type {Readonly<Record<string, string>>} */
const STATEMENT_OP = Object.freeze({
  insert: OP_KIND.APPEND,
  insert_at: OP_KIND.INSERT_AT,
  update: OP_KIND.UPDATE,
  delete: OP_KIND.DELETE,
  rename: OP_KIND.RENAME,
  move: OP_KIND.MOVE,
  copy: OP_KIND.COPY,
  select: OP_KIND.SELECT,
});

/** @type {Readonly<Record<string, string>>} */
const CHANGE_OP = Object.freeze({
  append: OP_KIND.APPEND,
  insert: OP_KIND.INSERT_AT,
  set: OP_KIND.UPDATE,
  delete: OP_KIND.DELETE,
  rename: OP_KIND.RENAME,
  move: OP_KIND.MOVE,
  copy: OP_KIND.COPY,
});

/** Fields an op may carry besides `op`. Anything else in this set is refused. */
const USED = Object.freeze({
  append: new Set(["path", "address", "value"]),
  insert_at: new Set(["path", "address", "value", "index"]),
  update: new Set(["path", "select", "value"]),
  delete: new Set(["path", "select"]),
  rename: new Set(["path", "old", "new"]),
  move: new Set(["path", "to"]),
  copy: new Set(["path", "to"]),
  select: new Set(["path", "select"]),
});

const SHAPE_KEYS = ["path", "to", "select", "address", "index", "old", "new", "value"];

/**
 * @param {XaiopOp[]} ops
 * @param {{ symbolKeys?: boolean }} [options]
 * @returns {string}
 */
export function compileOps(ops: XaiopOp[], options?: { symbolKeys?: boolean }): string {
  const opt = readOptions(options);
  if (!Array.isArray(ops)) {
    throw new XaiopEncodeError("compileOps requires an array of operations");
  }
  /** @type {string[]} */
  const lines = [];
  for (let i = 0; i < ops.length; i++) {
    emitOp(lines, ops[i], opt.symbolKeys);
  }
  return finish(lines);
}

/**
 * @param {XaiopStatement} statement
 * @param {{ symbolKeys?: boolean }} [options]
 * @returns {string}
 */
export function compileStatement(
  statement: XaiopStatement,
  options?: { symbolKeys?: boolean },
): string {
  return compileOps([statementToOp(statement)], options);
}

/**
 * @param {XaiopChange[]} events
 * @param {{ symbolKeys?: boolean }} [options]
 * @returns {string}
 */
export function compileChanges(
  events: XaiopChange[],
  options?: { symbolKeys?: boolean },
): string {
  if (!Array.isArray(events)) {
    throw new XaiopEncodeError("compileChanges requires an array of changes");
  }
  return compileOps(events.map((event) => changeToOp(event)), options);
}

/**
 * Dot-absolute encoding. Does not change `encodeSync`.
 * Root keys are walked in insertion order. Each root scalar is `.` plus one
 * content line. A nested object is `.` then `@path`, then its scalar fields.
 * An empty object is entered and has no content lines. Arrays are opened with
 * `>name-` because `@` does not create an array. No `+`, `~`, `^`, `%`, or
 * element addresses are emitted.
 *
 * @param {unknown} value
 * @param {{ symbolKeys?: boolean }} [options]
 * @returns {string}
 */
export function encodeAbsolute(
  value: unknown,
  options?: { symbolKeys?: boolean },
): string {
  const opt = readOptions(options);
  if (value === null || value === undefined) {
    throw new XaiopEncodeError(
      `cannot encode ${value === null ? "null" : "undefined"} as a document root`,
    );
  }
  /** @type {string[]} */
  const lines = [];
  if (Array.isArray(value)) {
    lines.push("-");
    emitJsonArray(lines, value, opt.symbolKeys, []);
    return finish(lines);
  }
  if (!isPlainObject(value)) {
    throw new XaiopEncodeError(
      "object document root requires a plain object (or use an array root)",
      { path: "$" },
    );
  }
  walkAbsolute(lines, value, [], opt.symbolKeys, false);
  return finish(lines);
}

/**
 * @param {string[]} lines
 * @param {any} op
 * @param {boolean} symbolKeys
 */
function emitOp(lines, op, symbolKeys) {
  if (op === null || typeof op !== "object" || Array.isArray(op)) {
    throw new XaiopEncodeError("operation must be an object");
  }
  const kind = op.op;
  if (typeof kind !== "string" || !USED[kind]) {
    throw new XaiopEncodeError(`unknown operation: ${String(kind)}`);
  }
  rejectUnused(op, kind);
  switch (kind) {
    case OP_KIND.APPEND:
      emitAppend(lines, op, symbolKeys);
      return;
    case OP_KIND.INSERT_AT:
      emitInsertAt(lines, op, symbolKeys);
      return;
    case OP_KIND.UPDATE:
      emitUpdate(lines, op, symbolKeys);
      return;
    case OP_KIND.DELETE:
      emitDelete(lines, op, symbolKeys);
      return;
    case OP_KIND.RENAME:
      emitRename(lines, op, symbolKeys);
      return;
    case OP_KIND.MOVE:
      emitTransfer(lines, op, symbolKeys, false);
      return;
    case OP_KIND.COPY:
      emitTransfer(lines, op, symbolKeys, true);
      return;
    case OP_KIND.SELECT:
      return;
    default:
      throw new XaiopEncodeError(`unknown operation: ${String(kind)}`);
  }
}

/**
 * @param {string[]} lines
 * @param {any} op
 * @param {boolean} symbolKeys
 */
function emitAppend(lines, op, symbolKeys) {
  if (op.value == null) {
    throw new XaiopEncodeError("append requires a value");
  }
  pushNav(lines, op.path, symbolKeys);
  const kind = elementKind(op.value);
  const where = pathLabel(op.path);
  if (kind === "scalar") {
    const payload = scalarPayload(op.value.scalar, where);
    if (op.address != null) {
      lines.push(`'${requireAddress(op.address)} ${payload}`);
    } else {
      lines.push(formatScalarElement(op.value.scalar, where));
    }
    return;
  }
  if (kind === "array") {
    if (op.address != null) {
      throw new XaiopEncodeError("element address is not valid on an appended array");
    }
    lines.push("-");
    emitElementArray(lines, op.value.array, symbolKeys, where);
    lines.push("<");
    return;
  }
  lines.push(op.address != null ? `>'${requireAddress(op.address)}` : ">");
  emitElementFields(lines, op.value.object, symbolKeys, where);
}

/**
 * `+n` inserts an empty object. A scalar or array payload is a compile error.
 * @param {string[]} lines
 * @param {any} op
 * @param {boolean} symbolKeys
 */
function emitInsertAt(lines, op, symbolKeys) {
  if (op.index == null) {
    throw new XaiopEncodeError("insert_at requires an index");
  }
  const n = indexToken(op.index, "insert index");
  if (op.value != null) {
    const kind = elementKind(op.value);
    if (kind === "scalar") {
      throw new XaiopEncodeError("+n does not produce a scalar");
    }
    if (kind === "array") {
      throw new XaiopEncodeError("+n does not produce an array");
    }
  }
  pushNav(lines, op.path, symbolKeys);
  let line = `+${n}`;
  if (op.address != null) line += `'${requireAddress(op.address)}`;
  lines.push(line);
  if (op.value != null) {
    emitElementFields(lines, op.value.object, symbolKeys, pathLabel(op.path));
  }
}

/**
 * @param {string[]} lines
 * @param {any} op
 * @param {boolean} symbolKeys
 */
function emitUpdate(lines, op, symbolKeys) {
  if (op.value == null) {
    throw new XaiopEncodeError("update requires a value");
  }
  const kind = elementKind(op.value);
  if (kind !== "object") {
    throw new XaiopEncodeError("update writes object content lines");
  }
  pushNav(lines, op.path, symbolKeys);
  if (op.select != null) lines.push(encodeSelect(op.select, symbolKeys));
  emitElementFields(lines, op.value.object, symbolKeys, pathLabel(op.path));
}

/**
 * With a select: locate, then bare `&`. Without one: `&path`, no leading `@`.
 * @param {string[]} lines
 * @param {any} op
 * @param {boolean} symbolKeys
 */
function emitDelete(lines, op, symbolKeys) {
  if (op.select != null) {
    pushNav(lines, op.path, symbolKeys);
    lines.push(encodeSelect(op.select, symbolKeys));
    lines.push("&");
    return;
  }
  const path = segmentsOf(op.path, "path");
  if (path.length === 0) {
    throw new XaiopEncodeError("delete requires a path or a select");
  }
  lines.push(`&${encodeSegments(path, symbolKeys)}`);
}

/**
 * Enter the object, then `%old>new`. Both sides are keys, not paths.
 * @param {string[]} lines
 * @param {any} op
 * @param {boolean} symbolKeys
 */
function emitRename(lines, op, symbolKeys) {
  if (typeof op.old !== "string" || typeof op.new !== "string") {
    throw new XaiopEncodeError("rename requires old and new keys");
  }
  const where = pathLabel(op.path);
  assertKey(op.old, where, symbolKeys);
  assertKey(op.new, where, symbolKeys);
  if (op.old === op.new) {
    throw new XaiopEncodeError("rename target is the same label");
  }
  pushNav(lines, op.path, symbolKeys);
  lines.push(
    `%${encodeWireLabel(op.old, symbolKeys)}>${encodeWireLabel(op.new, symbolKeys)}`,
  );
}

/**
 * One `~src>>dst` or `^src>>dst` line. No leading `@`.
 * @param {string[]} lines
 * @param {any} op
 * @param {boolean} symbolKeys
 * @param {boolean} copy
 */
function emitTransfer(lines, op, symbolKeys, copy) {
  const verb = copy ? "copy" : "move";
  const src = segmentsOf(op.path, "path");
  const dst = segmentsOf(op.to, "to");
  if (src.length === 0 || dst.length === 0) {
    throw new XaiopEncodeError(`${verb} requires path and to`);
  }
  const head = copy ? "^" : "~";
  lines.push(`${head}${encodeSegments(src, symbolKeys)}>>${encodeSegments(dst, symbolKeys)}`);
}

/**
 * @param {string[]} lines
 * @param {XaiopSegment[]|null|undefined} path
 * @param {boolean} symbolKeys
 */
function pushNav(lines, path, symbolKeys) {
  const segs = segmentsOf(path, "path");
  if (segs.length === 0) return;
  lines.push(`@${encodeSegments(segs, symbolKeys)}`);
}

/**
 * @param {XaiopSelect} select
 * @param {boolean} symbolKeys
 * @returns {string}
 */
function encodeSelect(select, symbolKeys) {
  if (select === null || typeof select !== "object" || Array.isArray(select)) {
    throw new XaiopEncodeError("select must be an object");
  }
  switch (select.kind) {
    case "index":
      return `?${indexToken(select.index, "select index")}`;
    case "range": {
      const start = indexToken(select.start, "select range start");
      const end = indexToken(select.end, "select range end");
      if (Number(start) > Number(end)) {
        throw new XaiopEncodeError("select range start is greater than end");
      }
      return `?${start}..${end}`;
    }
    case "last":
      return "?-1";
    case "address":
      return `?'${requireAddress(select.address)}`;
    case "field": {
      if (typeof select.key !== "string") {
        throw new XaiopEncodeError("select field requires a key");
      }
      assertKey(select.key, "select", symbolKeys);
      assertJsonSlot(select.value, "select");
      return `?${formatContent(encodeWireLabel(select.key, symbolKeys), select.value, "select")}`;
    }
    default:
      throw new XaiopEncodeError(`unknown select kind: ${String(select && select.kind)}`);
  }
}

/**
 * @param {string[]} lines
 * @param {XaiopField[]} fields
 * @param {boolean} symbolKeys
 * @param {string} path
 */
function emitElementFields(lines, fields, symbolKeys, path) {
  if (!Array.isArray(fields)) {
    throw new XaiopEncodeError("object fields must be an ordered array", { path });
  }
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (
      field === null ||
      typeof field !== "object" ||
      Array.isArray(field) ||
      typeof field.key !== "string"
    ) {
      throw new XaiopEncodeError("object field must be {key, value}", { path });
    }
    const child = path ? `${path}.${field.key}` : field.key;
    assertKey(field.key, child, symbolKeys);
    writeKeyedElement(
      lines,
      encodeWireLabel(field.key, symbolKeys),
      field.value,
      symbolKeys,
      child,
    );
  }
}

/**
 * @param {string[]} lines
 * @param {string} wireKey
 * @param {XaiopElement} value
 * @param {boolean} symbolKeys
 * @param {string} path
 */
function writeKeyedElement(lines, wireKey, value, symbolKeys, path) {
  const kind = elementKind(value);
  if (kind === "scalar") {
    lines.push(formatContent(wireKey, value.scalar, path));
    return;
  }
  if (kind === "array") {
    lines.push(`>${wireKey}-`);
    emitElementArray(lines, value.array, symbolKeys, path);
    lines.push("<");
    return;
  }
  lines.push(`>${wireKey}`);
  emitElementFields(lines, value.object, symbolKeys, path);
  lines.push("<");
}

/**
 * @param {string[]} lines
 * @param {XaiopElement[]} elements
 * @param {boolean} symbolKeys
 * @param {string} path
 */
function emitElementArray(lines, elements, symbolKeys, path) {
  if (!Array.isArray(elements)) {
    throw new XaiopEncodeError("array elements must be an array", { path });
  }
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const child = `${path}[${i}]`;
    if (el === undefined) {
      throw new XaiopEncodeError("sparse arrays (undefined elements) are not encodable", {
        path: child,
      });
    }
    const kind = elementKind(el);
    if (kind === "scalar") {
      lines.push(formatScalarElement(el.scalar, child));
      continue;
    }
    if (kind === "array") {
      lines.push("-");
      emitElementArray(lines, el.array, symbolKeys, child);
      lines.push("<");
      continue;
    }
    lines.push(">");
    emitElementFields(lines, el.object, symbolKeys, child);
    lines.push("<");
  }
}

/**
 * @param {string[]} lines
 * @param {Record<string, unknown>} obj
 * @param {string[]} path
 * @param {boolean} symbolKeys
 * @param {boolean} inside cursor is already inside this object after `.` / `@path`
 */
function walkAbsolute(lines, obj, path, symbolKeys, inside) {
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const val = obj[key];
    if (val === undefined) continue;
    const childSegs = path.concat(key);
    const childPath = formatJsonPath(childSegs);
    assertKey(key, childPath, symbolKeys);
    const wireKey = encodeWireLabel(key, symbolKeys);

    if (isJsonScalar(val)) {
      if (!inside) {
        lines.push(".");
        if (path.length) lines.push(`@${encodeAbsPath(path, symbolKeys)}`);
      }
      lines.push(formatContent(wireKey, val, childPath));
      // Root scalars each open their own `.` phase. Nested scalars stay in
      // the object that was just entered, until a nested object leaves it.
      inside = path.length > 0;
      continue;
    }

    if (isPlainObject(val)) {
      lines.push(".");
      lines.push(`@${encodeAbsPath(childSegs, symbolKeys)}`);
      walkAbsolute(lines, val, childSegs, symbolKeys, true);
      inside = false;
      continue;
    }

    if (Array.isArray(val)) {
      if (!inside) {
        lines.push(".");
        if (path.length) lines.push(`@${encodeAbsPath(path, symbolKeys)}`);
      }
      lines.push(`>${wireKey}-`);
      emitJsonArray(lines, val, symbolKeys, childSegs);
      lines.push("<");
      inside = path.length > 0;
      continue;
    }

    throw new XaiopEncodeError(`unsupported value type: ${typeName(val)}`, {
      path: childPath,
    });
  }
}

/**
 * Relative array body, same element lines as `encodeSync`: `>`, `:value`,
 * and `key:value`. No indexes, addresses, or `+ ~ ^ %`.
 * @param {string[]} lines
 * @param {unknown[]} arr
 * @param {boolean} symbolKeys
 * @param {(string|number)[]} segs
 */
function emitJsonArray(lines, arr, symbolKeys, segs) {
  for (let i = 0; i < arr.length; i++) {
    const el = arr[i];
    const elSegs = segs.concat(i);
    const elPath = formatJsonPath(elSegs);
    if (el === undefined) {
      throw new XaiopEncodeError("sparse arrays (undefined elements) are not encodable", {
        path: elPath,
      });
    }
    if (isJsonScalar(el)) {
      lines.push(formatScalarElement(el, elPath));
      continue;
    }
    if (Array.isArray(el)) {
      lines.push("-");
      emitJsonArray(lines, el, symbolKeys, elSegs);
      lines.push("<");
      continue;
    }
    if (isPlainObject(el)) {
      lines.push(">");
      emitJsonFields(lines, el, symbolKeys, elSegs);
      lines.push("<");
      continue;
    }
    throw new XaiopEncodeError(`unsupported value type: ${typeName(el)}`, {
      path: elPath,
    });
  }
}

/**
 * @param {string[]} lines
 * @param {Record<string, unknown>} obj
 * @param {boolean} symbolKeys
 * @param {(string|number)[]} segs
 */
function emitJsonFields(lines, obj, symbolKeys, segs) {
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const val = obj[key];
    if (val === undefined) continue;
    const childSegs = segs.concat(key);
    const childPath = formatJsonPath(childSegs);
    assertKey(key, childPath, symbolKeys);
    const wireKey = encodeWireLabel(key, symbolKeys);
    if (isJsonScalar(val)) {
      lines.push(formatContent(wireKey, val, childPath));
      continue;
    }
    if (Array.isArray(val)) {
      lines.push(`>${wireKey}-`);
      emitJsonArray(lines, val, symbolKeys, childSegs);
      lines.push("<");
      continue;
    }
    if (isPlainObject(val)) {
      lines.push(`>${wireKey}`);
      emitJsonFields(lines, val, symbolKeys, childSegs);
      lines.push("<");
      continue;
    }
    throw new XaiopEncodeError(`unsupported value type: ${typeName(val)}`, {
      path: childPath,
    });
  }
}

/**
 * @param {XaiopSegment[]} segments
 * @param {boolean} symbolKeys
 * @returns {string}
 */
function encodeSegments(segments, symbolKeys) {
  /** @type {string[]} */
  const out = new Array(segments.length);
  for (let i = 0; i < segments.length; i++) {
    out[i] = encodeSegment(segments[i], symbolKeys, `path[${i}]`);
  }
  return out.join(">");
}

/**
 * @param {string[]} keys
 * @param {boolean} symbolKeys
 */
function encodeAbsPath(keys, symbolKeys) {
  let out = "";
  for (let i = 0; i < keys.length; i++) {
    if (i) out += ">";
    out += encodeWireLabel(keys[i], symbolKeys);
  }
  return out;
}

/**
 * @param {any} seg
 * @param {boolean} symbolKeys
 * @param {string} where
 * @returns {string}
 */
function encodeSegment(seg, symbolKeys, where) {
  if (seg === null || typeof seg !== "object" || Array.isArray(seg)) {
    throw new XaiopEncodeError("path segment must be an object", { path: where });
  }
  if (seg.kind === "key") {
    assertKey(seg.key, where, symbolKeys);
    return encodeWireLabel(seg.key, symbolKeys);
  }
  if (seg.kind === "index") {
    return `?${indexToken(seg.index, "path index")}`;
  }
  if (seg.kind === "address") {
    return `'${requireAddress(seg.address)}`;
  }
  throw new XaiopEncodeError(`unknown path segment kind: ${String(seg.kind)}`, {
    path: where,
  });
}

/**
 * @param {any} value
 * @returns {"scalar"|"object"|"array"}
 */
function elementKind(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new XaiopEncodeError("value must be {scalar}, {object}, or {array}");
  }
  const hasScalar = Object.prototype.hasOwnProperty.call(value, "scalar");
  const hasObject = Object.prototype.hasOwnProperty.call(value, "object");
  const hasArray = Object.prototype.hasOwnProperty.call(value, "array");
  const n = (hasScalar ? 1 : 0) + (hasObject ? 1 : 0) + (hasArray ? 1 : 0);
  if (n !== 1) {
    throw new XaiopEncodeError("value must be exactly one of {scalar}, {object}, or {array}");
  }
  if (hasScalar) {
    assertJsonSlot(value.scalar, "value");
    return "scalar";
  }
  if (hasObject) return "object";
  return "array";
}

/**
 * Content payload after the colon, including a forced-string marker space.
 * @param {JsonSlot} value
 * @param {string} path
 */
function scalarPayload(value, path) {
  assertJsonSlot(value, path);
  const line = formatScalarElement(value, path);
  return line.slice(1);
}

/**
 * @param {unknown} value
 * @param {string} path
 * @returns {asserts value is JsonSlot}
 */
function assertJsonSlot(value, path) {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return;
  }
  throw new XaiopEncodeError(
    "scalar slot must be null, boolean, number, or string",
    { path },
  );
}

/**
 * @param {unknown} value
 * @returns {value is JsonSlot}
 */
function isJsonScalar(value) {
  return (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  );
}

/**
 * @param {unknown} n
 * @param {string} what
 * @returns {string}
 */
function indexToken(n, what) {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
    throw new XaiopEncodeError(`${what} must be a non-negative integer`);
  }
  return String(n);
}

/**
 * @param {unknown} addr
 * @returns {string}
 */
function requireAddress(addr) {
  if (typeof addr !== "string" || !isValidAddress(addr)) {
    throw new XaiopEncodeError(`invalid element address: ${JSON.stringify(addr)}`);
  }
  return addr;
}

/**
 * Same address grammar the parser accepts.
 * @param {string} addr
 */
function isValidAddress(addr) {
  if (!addr) return false;
  let last = 0;
  for (let i = 0; i < addr.length; ) {
    const cp = addr.codePointAt(i);
    if (cp <= 0x20 || isAddrForbidden(cp)) return false;
    last = cp;
    i += cp > 0xffff ? 2 : 1;
  }
  return last !== 0x2d;
}

/** @param {number} cp */
function isAddrForbidden(cp) {
  return (
    cp === 0x3e ||
    cp === 0x3c ||
    cp === 0x3d ||
    cp === 0x21 ||
    cp === 0x26 ||
    cp === 0x3a ||
    cp === 0x27 ||
    cp === 0x3f ||
    cp === 0x23 ||
    cp === 0x40 ||
    cp === 0x25 ||
    cp === 0x2b ||
    cp === 0x7e ||
    cp === 0x5e ||
    cp === 0x2e
  );
}

/**
 * @param {any} path
 * @param {string} label
 * @returns {XaiopSegment[]}
 */
function segmentsOf(path, label) {
  if (path == null) return [];
  if (!Array.isArray(path)) {
    throw new XaiopEncodeError(`${label} must be an array of segments`);
  }
  return path;
}

/**
 * @param {XaiopSegment[]|null|undefined} path
 */
function pathLabel(path) {
  if (!Array.isArray(path) || path.length === 0) return "$";
  /** @type {(string|number)[]} */
  const segs = [];
  for (let i = 0; i < path.length; i++) {
    const seg = path[i];
    if (!seg || typeof seg !== "object") return "$";
    if (seg.kind === "key") segs.push(seg.key);
    else if (seg.kind === "index") segs.push(seg.index);
    else if (seg.kind === "address") segs.push(`'${seg.address}`);
  }
  return formatJsonPath(segs);
}

/**
 * @param {any} op
 * @param {string} kind
 */
function rejectUnused(op, kind) {
  const used = USED[kind];
  for (let i = 0; i < SHAPE_KEYS.length; i++) {
    const key = SHAPE_KEYS[i];
    if (op[key] != null && !used.has(key)) {
      throw new XaiopEncodeError(`${kind} does not use ${key}`);
    }
  }
}

/**
 * @param {any} statement
 * @returns {XaiopOp}
 */
function statementToOp(statement) {
  if (statement === null || typeof statement !== "object" || Array.isArray(statement)) {
    throw new XaiopEncodeError("statement must be an object");
  }
  const op = STATEMENT_OP[statement.verb];
  if (!op) {
    throw new XaiopEncodeError(`unknown statement verb: ${String(statement.verb)}`);
  }
  return copyShape(op, statement);
}

/**
 * @param {any} event
 * @returns {XaiopOp}
 */
function changeToOp(event) {
  if (event === null || typeof event !== "object" || Array.isArray(event)) {
    throw new XaiopEncodeError("change must be an object");
  }
  const op = CHANGE_OP[event.verb];
  if (!op) {
    throw new XaiopEncodeError(`unknown change verb: ${String(event.verb)}`);
  }
  return copyShape(op, event);
}

/**
 * @param {string} op
 * @param {any} source
 * @returns {XaiopOp}
 */
function copyShape(op, source) {
  /** @type {XaiopOp} */
  const out = { op };
  for (let i = 0; i < SHAPE_KEYS.length; i++) {
    const key = SHAPE_KEYS[i];
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

/**
 * @param {{ symbolKeys?: boolean }|null|undefined} options
 * @returns {{ symbolKeys: boolean }}
 */
function readOptions(options) {
  if (options == null) return { symbolKeys: false };
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new XaiopEncodeError("options must be an object");
  }
  const keys = Object.keys(options);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== "symbolKeys") {
      throw new XaiopEncodeError(`unknown option: ${keys[i]}`);
    }
  }
  return { symbolKeys: options.symbolKeys === true };
}

/**
 * @param {string[]} lines
 * @returns {string}
 */
function finish(lines) {
  if (lines.length === 0) return "";
  return lines.join("\n") + "\n";
}

/** @param {unknown} v */
function typeName(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}
