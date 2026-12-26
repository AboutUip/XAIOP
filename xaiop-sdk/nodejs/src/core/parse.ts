// @ts-nocheck
import { cloneJson, setJsonKey } from "./clone.js";
import { CompatPolicy, resolveCompatOptions } from "./compat.js";
import { decodeWireLabel } from "./label-escape.js";

/** @typedef {'object'|'array'|'fragment'|'scalar'} NodeKind */
type CompatFixId = keyof typeof import("./compat.js").COMPAT_FIX_DEFAULTS;

interface ParseOptions {
  compat?: boolean | CompatPolicy | Partial<Record<CompatFixId, boolean>>;
  symbolKeys?: boolean;
}

/**
 * Deterministic XAIOP parser (protocol v0.8.0).
 * Silent repair exists only under an explicit compatibility policy.
 * Optional {@link ParseOptions.symbolKeys}: decode U+001F label escapes (pair with encode).
 */

export class XaiopSyntaxError extends Error {
  /**
   * @param {string} message
   * @param {{ line?: number }} [meta]
   */
  constructor(message, meta = {}) {
    super(meta.line != null ? `line ${meta.line}: ${message}` : message);
    this.name = "XaiopSyntaxError";
    this.line = meta.line;
  }
}

/**
 * Root fragment: named bindings at Root **without** an entered anonymous outer object.
 * Semantic notation is `"a":{}` (not a standalone JSON document `{"a":{}}`).
 */
export class XaiopFragment {
  constructor(public entries: Record<string, unknown>) {}

  get isFragment() {
    return true;
  }

  /** @returns {string} e.g. `"a":{}` or `"a":{},"b":1` */
  notation() {
    return Object.entries(this.entries)
      .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
      .join(",");
  }
}

/**
 * @param {boolean|CompatPolicy|Partial<Record<CompatFixId, boolean>>|ParseOptions} [second=false]
 * @returns {{ compat: ReturnType<typeof resolveCompatOptions>, symbolKeys: boolean }}
 */
function resolveParseOptions(second = false) {
  if (
    second &&
    typeof second === "object" &&
    !(second instanceof CompatPolicy) &&
    ("symbolKeys" in second ||
      ("compat" in second && !("forcedRoot" in /** @type {object} */ (second))))
  ) {
    const o = /** @type {ParseOptions} */ (second);
    return {
      compat: resolveCompatOptions(o.compat ?? false),
      symbolKeys: o.symbolKeys === true,
    };
  }
  return {
    compat: resolveCompatOptions(/** @type {any} */ (second)),
    symbolKeys: false,
  };
}

/**
 * @param {string} source
 * @param {boolean|CompatPolicy|Partial<Record<CompatFixId, boolean>>|ParseOptions} [compatOrOptions=false]
 *   `false` = strict; `true` = all fixes on; `{ compat?, symbolKeys? }` = options object
 * @returns {unknown|XaiopFragment}
 */
export function parseSync(source, compatOrOptions = false) {
  if (typeof source !== "string") {
    throw new TypeError("XAIOP source must be a string");
  }
  const { compat, symbolKeys } = resolveParseOptions(compatOrOptions);
  return new Parser(source, { compat, symbolKeys }).parse();
}

/**
 * @param {string} source
 * @param {boolean|CompatPolicy|Partial<Record<CompatFixId, boolean>>|ParseOptions} [compatOrOptions=false]
 * @returns {Promise<unknown|XaiopFragment>}
 */
export async function parseAsync(source, compatOrOptions = false) {
  return parseSync(source, compatOrOptions);
}

/**
 * Incremental parser: feed complete lines (or phase text) while keeping one live tree.
 * Semantically equivalent to `parseSync` over the concatenation of fed text.
 * Used by stream checkpoint to avoid re-parsing the growing prefix on every `.`.
 */
export class LiveXaiopParser {
  /**
   * @param {boolean|import("./compat.js").CompatPolicy|Partial<Record<CompatFixId, boolean>>|ParseOptions} [compatOrOptions=false]
   */
  constructor(compatOrOptions: boolean | CompatPolicy | Partial<Record<CompatFixId, boolean>> | ParseOptions = false) {
    const { compat, symbolKeys } = resolveParseOptions(compatOrOptions);
    this._p = Parser.createLive(compat, symbolKeys);
  }

  /**
   * @param {string} line complete logical line (no trailing LF/CRLF)
   * @returns {this}
   */
  feedLine(line) {
    this._p.feedLine(line);
    return this;
  }

  /**
   * Bulk feed already-validated string lines (checkpoint hot path).
   * @param {string[]} lines
   * @returns {this}
   */
  feedLines(lines) {
    const p = this._p;
    for (let i = 0; i < lines.length; i++) p.feedLineFast(lines[i]);
    return this;
  }

  /**
   * Feed every logical line in `text` (same splitting as `parseSync`).
   * **No half-line buffer across calls:** a trailing segment without LF/CRLF is
   * treated as a complete line. Arbitrary network chunks belong on
   * `DotCheckpointEngine.push` / `XaiopStream`, not here.
   * @param {string} text
   * @returns {this}
   */
  feedText(text) {
    if (typeof text !== "string") {
      throw new TypeError("XAIOP live feedText requires a string");
    }
    if (!text) return this;
    for (const line of splitLines(text)) {
      this._p.feedLineFast(line);
    }
    return this;
  }

  /**
   * Current document value (live reference — further feeds mutate it).
   * Callers that expose snapshots must clone (e.g. `materializeSnapshot`).
   * @returns {unknown|XaiopFragment}
   */
  value() {
    return this._p.result();
  }

  /**
   * Structure lines that restore Cursor after `.` (named `>` / `>name-` chain).
   * Empty when already at Root container.
   * @returns {string[]}
   */
  cursorRestoreLines() {
    return this._p.cursorRestoreLines();
  }

  /**
   * Cursor locations after the lines fed so far.
   * One entry per broadcast cursor. `path` is the container address
   * (array indexes are numbers). `length` is the array length, or -1.
   * @returns {{ path: (string|number)[], kind: string, length: number }[]}
   */
  cursorInfos() {
    return this._p.cursorInfos();
  }
}

class Parser {
  /**
   * @param {string} source
   * @param {{ compat?: Readonly<Record<CompatFixId, boolean>>|null, symbolKeys?: boolean }} [options]
   */
  constructor(source, options = {}) {
    /** @type {string} */
    this._source = source;
    /** Lazily split; STRICT one-shot parse never materializes this. @type {string[]|null} */
    this._lines = null;
    this.lineNo = 0;
    /** Lines accepted via feedLine (live mode). */
    this._fed = 0;
    /** Whether forcedRoot injection has been decided. */
    this._compatRootReady = false;
    /** @type {unknown} */
    this.root = undefined;
    /** @type {Record<string, unknown>|null} */
    this.fragmentEntries = null;
    /** @type {'none'|'object'|'array'|'fragment'} */
    this.docKind = "none";
    /** @type {{ kind: NodeKind, value: unknown, viaKey?: string|null, viaIndex?: number }[]} */
    this.stack = [];
    /**
     * When set, write/pop ops fan out to every cursor stack (broadcast mode after `!`).
     * Cleared by `.`.
     * @type {{ kind: NodeKind, value: object|unknown[] }[][]|null}
     */
    this.broadcastStacks = null;
    /** @type {'init'|'active'} */
    this.phase = "init";
    /**
     * Fine-grained compatibility policy, or `null` for strict (protocol-faithful) parse.
     * @type {Readonly<Record<CompatFixId, boolean>>|null}
     */
    this.compat = options.compat ?? null;
    /** @type {boolean} */
    this.symbolKeys = options.symbolKeys === true;
    /**
     * Element addresses, parallel to each array. Absent list means every slot is unaddressed.
     * Not part of {@link result}.
     * @type {WeakMap<object, (string|null)[]>}
     */
    this._elemAddrs = new WeakMap();
  }

  /**
   * @param {Readonly<Record<CompatFixId, boolean>>|null} compat
   * @param {boolean} [symbolKeys]
   * @returns {Parser}
   */
  static createLive(compat, symbolKeys = false) {
    return new Parser("", { compat, symbolKeys });
  }

  /** @returns {string[]} */
  get lines() {
    if (this._lines === null) {
      this._lines = splitLines(this._source);
    }
    return this._lines;
  }

  /** @param {string} wireName */
  _logicalName(wireName) {
    return decodeWireLabel(wireName, this.symbolKeys);
  }

  /**
   * @param {string} line
   */
  feedLine(line) {
    if (typeof line !== "string") {
      throw new TypeError("XAIOP live feedLine requires a string");
    }
    this.feedLineFast(line);
  }

  /**
   * Hot path: `line` must already be a string (no typeof check).
   * @param {string} line
   */
  feedLineFast(line) {
    this._fed += 1;
    this.lineNo = this._fed;
    const logical = this._fed === 1 ? stripBom(line) : line;
    if (this.fixEnabled("forcedRoot") && !this._compatRootReady) {
      this._compatRootReady = true;
      this._injectCompatRootIfNeeded(logical);
    }
    if (logical.length === 0) {
      throw new XaiopSyntaxError("empty line is a Content syntax error", {
        line: this.lineNo,
      });
    }
    this.handleLineCompat(logical);
  }

  /**
   * Compatibility forcedRoot for live feeds (mirrors ensureCompatRootOpener).
   * @param {string} firstLine already BOM-stripped
   */
  _injectCompatRootIfNeeded(firstLine) {
    const first = this.rewriteCompatLine(firstLine);
    if (first === ">" || first === "-") {
      return;
    }
    this.root = {};
    this.docKind = "object";
    this.fragmentEntries = null;
    this.stack = [{ kind: "object", value: /** @type {object} */ (this.root) }];
    this.phase = "active";
  }

  /** @returns {unknown|XaiopFragment} */
  result() {
    if (this.docKind === "fragment") {
      // Share entries object; materializeSnapshot / cloneJson own isolation.
      return new XaiopFragment(
        /** @type {Record<string, unknown>} */ (this.fragmentEntries),
      );
    }
    if (this.root === undefined) {
      return {};
    }
    return this.root;
  }

  /** @returns {boolean} */
  get compatibilityMode() {
    return this.compat != null;
  }

  /**
   * @param {CompatFixId} id
   * @returns {boolean}
   */
  fixEnabled(id) {
    return !!(this.compat && this.compat[id]);
  }

  parse() {
    if (this.fixEnabled("forcedRoot")) {
      this.ensureCompatRootOpener();
      this._compatRootReady = true;
    }
    if (this.compat === null) {
      return this._parseOneShot(this._source);
    }
    const lines = this.lines;
    for (let i = 0; i < lines.length; i++) {
      this.lineNo = i + 1;
      // BOM only appears on the first physical line of a stream/document.
      const line = i === 0 ? stripBom(lines[i]) : lines[i];
      if (line.length === 0) {
        throw new XaiopSyntaxError("empty line is a Content syntax error", {
          line: this.lineNo,
        });
      }
      this.handleLineCompat(line);
    }
    return this.result();
  }

  /**
   * Feed the wire without materializing a full line array (STRICT hot path).
   * @param {string} source
   * @returns {unknown|XaiopFragment}
   */
  _parseOneShot(source) {
    const n = source.length;
    let start = 0;
    let lineNo = 0;
    while (start < n) {
      let i = start;
      while (i < n) {
        const c = source.charCodeAt(i);
        if (c === 10 || c === 13) break;
        i++;
      }
      let line = source.slice(start, i);
      let next;
      if (i < n) {
        next =
          source.charCodeAt(i) === 13 &&
          i + 1 < n &&
          source.charCodeAt(i + 1) === 10
            ? i + 2
            : i + 1;
      } else {
        next = n;
      }
      if (line.length === 0) {
        if (restOnlyEols(source, next)) break;
        lineNo++;
        throw new XaiopSyntaxError("empty line is a Content syntax error", {
          line: lineNo,
        });
      }
      lineNo++;
      this.lineNo = lineNo;
      if (lineNo === 1) {
        line = stripBom(line);
        if (line.length === 0) {
          throw new XaiopSyntaxError("empty line is a Content syntax error", {
            line: lineNo,
          });
        }
      }
      this.handleLine(line);
      if (next >= n) break;
      start = next;
    }
    return this.result();
  }

  /**
   * Compatibility only: outer document must be a complete anonymous object or array.
   * First line `>` or `-` → leave as declared. Otherwise inject an empty object root
   * (same effect as a missing leading `>`), so `>name` / Content do not enter fragment mode.
   */
  ensureCompatRootOpener() {
    if (this.lines.length === 0) {
      return;
    }
    const first = this.rewriteCompatLine(stripBom(this.lines[0]));
    if (first === ">" || first === "-") {
      return;
    }
    this.root = {};
    this.docKind = "object";
    this.fragmentEntries = null;
    this.stack = [{ kind: "object", value: /** @type {object} */ (this.root) }];
    this.phase = "active";
  }

  /**
   * Compatibility-only deterministic line rewrites for common LLM slips.
   * Honours `rewriteBareNameArray` and `rewriteEnterLine` independently.
   * @param {string} line
   * @returns {string}
   */
  rewriteCompatLine(line) {
    const bareArray = this.fixEnabled("rewriteBareNameArray");
    const enterLine = this.fixEnabled("rewriteEnterLine");
    if (!bareArray && !enterLine) {
      return line;
    }

    // Trailing spaces (model padding); does not touch "key: value" forced-string rule.
    let s = enterLine ? line.replace(/\s+$/, "") : line;
    if (!s) return line;

    // bare `aliases-` / `tags-` (missing `>`) → `>aliases-`
    if (bareArray && /^[A-Za-z_][A-Za-z0-9_]*-$/.test(s)) {
      return `>${s}`;
    }

    if (enterLine && s.startsWith(">") && s.length > 1) {
      const rest = s.slice(1);
      const trimmedRest = rest.trim();
      // `>  ` / `>   ` → bare `>`
      if (!trimmedRest) {
        return ">";
      }
      // `>  characters-` → `>characters-`
      if (/^[A-Za-z_][A-Za-z0-9_]*-$/.test(trimmedRest)) {
        return `>${trimmedRest}`;
      }
      // `>shard_index:1` / `> id:x` — Label names cannot contain `:`; unique intent is Content
      if (trimmedRest.includes(":")) {
        return trimmedRest;
      }
      // `>  meta` → `>meta`
      if (trimmedRest !== rest) {
        return `>${trimmedRest}`;
      }
    }

    return s;
  }

  /**
   * Strict handle, or compatibility path with optional rewrite / ignore / pop-and-retry.
   * @param {string} line
   */
  handleLineCompat(line) {
    if (!this.compat) {
      this.handleLine(line);
      return;
    }

    const effective = this.rewriteCompatLine(line);
    if (!effective) {
      throw new XaiopSyntaxError("empty line is a Content syntax error", {
        line: this.lineNo,
      });
    }

    // Root 上多余的裸 `<`（典型：`.` 后再写 `<`）无合法语义 → 忽略
    if (
      this.fixEnabled("ignoreBareLeaveAtRoot") &&
      effective === "<" &&
      this.isAtDocumentRoot()
    ) {
      return;
    }

    try {
      this.handleLine(effective);
    } catch (err) {
      if (!(err instanceof XaiopSyntaxError)) throw err;
      if (!this.fixEnabled("popAndRetry")) throw err;
      this.recoverByPopping(effective, err);
    }
  }

  /** Cursor is on the document root frame (or empty); bare `<` is illegal here. */
  isAtDocumentRoot() {
    return this.stack.length <= 1;
  }

  /**
   * Pop one level at a time and re-apply `line` until:
   * - it succeeds, or
   * - the error message changes (stop; throw the new error), or
   * - Cursor cannot pop further (throw the original error).
   * @param {string} line
   * @param {XaiopSyntaxError} originalErr
   */
  recoverByPopping(line, originalErr) {
    const originalKey = syntaxErrorKey(originalErr);
    while (this.stack.length > 1) {
      try {
        this.popOnly();
      } catch {
        throw originalErr;
      }
      try {
        this.handleLine(line);
        return;
      } catch (err2) {
        if (!(err2 instanceof XaiopSyntaxError)) throw err2;
        if (syntaxErrorKey(err2) !== originalKey) {
          throw err2;
        }
      }
    }
    throw originalErr;
  }

  /** @param {string} line */
  handleLine(line) {
    if (line.length === 0) {
      throw new XaiopSyntaxError(
        `Bare Label or unknown line form: ${JSON.stringify(line)}`,
        { line: this.lineNo },
      );
    }

    // Content fast-path: typical nested Encode wires are mostly key:value lines.
    const head = line.charCodeAt(0);
    // `+ ~ ^ % '` are operators only when the line has no colon; a colon keeps 0.7 content.
    if (
      head === 43 ||
      head === 126 ||
      head === 94 ||
      head === 37 ||
      head === 39
    ) {
      if (line.indexOf(":") !== -1) {
        this._handleContentLine(line);
        return;
      }
      if (head === 43) {
        this._insertEmpty(line);
        return;
      }
      if (head === 126) {
        this._moveOrCopy(line, false);
        return;
      }
      if (head === 94) {
        this._moveOrCopy(line, true);
        return;
      }
      if (head === 37) {
        this._rename(line);
        return;
      }
      this._appendAddressedScalar(line);
      return;
    }
    if (!isOperatorHeadCode(head)) {
      this._handleContentLine(line);
      return;
    }

    // Protocol 0.6.0+: standalone custom-annotation line — no Cursor / tree effect.
    if (head === 35 /* # */) {
      return;
    }

    if (line === ".") {
      this.resetToRoot();
      return;
    }

    if (line === "<") {
      this.precheckBroadcastPop();
      if (this.broadcastStacks === null) {
        this.popOnly();
      } else {
        this.runOnCursors(() => this.popOnly());
      }
      return;
    }

    if (head === 60 /* < */ && line.length > 1) {
      const name = this._logicalName(line.slice(1));
      assertName(name, this.lineNo, this.symbolKeys);
      this.precheckBroadcastPop();
      if (this.broadcastStacks === null) {
        this.popOnly();
        this.createEnterNamedObject(name);
      } else {
        this.runOnCursors(() => {
          this.popOnly();
          this.createEnterNamedObject(name);
        });
      }
      return;
    }

    if (head === 61 /* = */) {
      this.requireNotBroadcast("=");
      this.locatePath(line.slice(1));
      return;
    }

    if (head === 64 /* @ */) {
      this.exactEnter(line.slice(1));
      return;
    }

    if (head === 33 /* ! */) {
      this.requireNotBroadcast("!");
      this.broadcastEnter(line.slice(1));
      return;
    }

    if (head === 63 /* ? */) {
      this.selectArrayElement(line.slice(1));
      return;
    }

    if (head === 38 /* & */) {
      if (line.length === 1) {
        this.deleteCurrentArrayElement();
        return;
      }
      this.deleteAtPath(line.slice(1));
      return;
    }

    if (line === ">") {
      if (this.broadcastStacks === null) {
        this.createEnterAnonymousObject();
      } else {
        this.runOnCursors(() => this.createEnterAnonymousObject());
      }
      return;
    }

    if (line === "-") {
      if (this.broadcastStacks === null) {
        this.createEnterAnonymousArray();
      } else {
        this.runOnCursors(() => this.createEnterAnonymousArray());
      }
      return;
    }

    if (head === 62 /* > */ && line.length > 2 && line.endsWith("-")) {
      const name = this._logicalName(line.slice(1, -1));
      assertName(name, this.lineNo, this.symbolKeys);
      if (this.broadcastStacks === null) {
        this.createEnterNamedArray(name);
      } else {
        this.runOnCursors(() => this.createEnterNamedArray(name));
      }
      return;
    }

    if (head === 62 /* > */ && line.length > 1) {
      if (line.includes(">>")) {
        throw new XaiopSyntaxError("same-symbol stacking >> is forbidden", {
          line: this.lineNo,
        });
      }
      const name = line.slice(1);
      // Array cursor + `>'addr` (no further `>`, not a `>name-`) appends an addressed object.
      // Any other cursor keeps the 0.7 key `'…`.
      if (
        name.startsWith("'") &&
        !name.includes(">") &&
        this._cursorsOnArray()
      ) {
        this._appendAddressedObject(name.slice(1));
        return;
      }
      // In-line >a>b composition: allow split
      if (name.includes(">")) {
        const parts = name.split(">").map((p) => this._logicalName(p));
        for (const p of parts) assertName(p, this.lineNo, this.symbolKeys);
        if (this.broadcastStacks === null) {
          for (const p of parts) this.createEnterNamedObject(p);
        } else {
          this.runOnCursors(() => {
            for (const p of parts) this.createEnterNamedObject(p);
          });
        }
        return;
      }
      const logical = this._logicalName(name);
      assertName(logical, this.lineNo, this.symbolKeys);
      if (this.broadcastStacks === null) {
        this.createEnterNamedObject(logical);
      } else {
        this.runOnCursors(() => this.createEnterNamedObject(logical));
      }
      return;
    }

    this._handleContentLine(line);
  }

  /**
   * Content `key:value` line (must contain a colon).
   * @param {string} line
   */
  _handleContentLine(line) {
    const colon = line.indexOf(":");
    if (colon === -1) {
      throw new XaiopSyntaxError(
        `Bare Label or unknown line form: ${JSON.stringify(line)}`,
        { line: this.lineNo },
      );
    }
    const key = this._logicalName(line.slice(0, colon));
    const value = parseValue(line.slice(colon + 1), this.lineNo);
    if (this.broadcastStacks === null) {
      // Hot path: STRICT one-shot Encode wires never broadcast.
      this.writeContent(key, value);
    } else {
      this.runOnCursors(() => this.writeContent(key, value));
    }
  }

  /** @param {string} op */
  requireNotBroadcast(op) {
    if (this.broadcastStacks) {
      throw new XaiopSyntaxError(
        `${op} while broadcast mode is active (emit . to reset first)`,
        { line: this.lineNo },
      );
    }
  }

  /** Fail before any pop if any broadcast cursor cannot leave. */
  precheckBroadcastPop() {
    if (!this.broadcastStacks) return;
    for (const st of this.broadcastStacks) {
      if (st.length <= 1) {
        throw new XaiopSyntaxError("< at Root is illegal", {
          line: this.lineNo,
        });
      }
    }
  }

  /**
   * Run a mutating op on the single Cursor, or fan out to every broadcast Cursor.
   * On any failure, the error propagates (all-or-nothing intent; earlier cursors may
   * already have mutated shared tree nodes).
   * @param {() => void} fn
   */
  runOnCursors(fn) {
    if (!this.broadcastStacks) {
      fn();
      return;
    }
    const stacks = this.broadcastStacks;
    for (let i = 0; i < stacks.length; i++) {
      this.stack = stacks[i].slice();
      fn();
      stacks[i] = this.stack;
    }
    this.stack = stacks[0].slice();
  }

  ensureDocumentObjectRoot() {
    if (this.phase === "init" || this.docKind === "none") {
      this.root = {};
      this.docKind = "object";
      this.fragmentEntries = null;
      this.stack = [{ kind: "object", value: /** @type {object} */ (this.root) }];
      this.phase = "active";
    }
  }

  /** Enter fragment mode: bindings at Root without anonymous outer object. */
  ensureFragmentRoot() {
    if (this.docKind === "object" || this.docKind === "array") {
      return;
    }
    if (this.docKind !== "fragment") {
      this.docKind = "fragment";
      this.fragmentEntries = {};
      this.root = undefined;
      this.stack = [
        {
          kind: "fragment",
          value: /** @type {object} */ (this.fragmentEntries),
        },
      ];
      this.phase = "active";
    }
  }

  resetToRoot() {
    this.broadcastStacks = null;
    if (this.docKind === "none") {
      this.stack = [];
      this.phase = "init";
      return;
    }
    if (this.docKind === "fragment") {
      this.stack = [
        {
          kind: "fragment",
          value: /** @type {object} */ (this.fragmentEntries),
        },
      ];
      this.phase = "active";
      return;
    }
    this.stack = [
      {
        kind: Array.isArray(this.root) ? "array" : "object",
        value: /** @type {object|unknown[]} */ (this.root),
      },
    ];
    this.phase = "active";
  }

  current() {
    if (this.stack.length === 0) {
      throw new XaiopSyntaxError("Cursor is at Root with no container", {
        line: this.lineNo,
      });
    }
    return this.stack[this.stack.length - 1];
  }

  popOnly() {
    if (this.stack.length <= 1) {
      throw new XaiopSyntaxError("< at Root is illegal", { line: this.lineNo });
    }
    this.stack.pop();
  }

  createEnterAnonymousObject() {
    if (this.phase === "init" || this.docKind === "none") {
      this.root = {};
      this.docKind = "object";
      this.fragmentEntries = null;
      this.stack = [{ kind: "object", value: this.root }];
      this.phase = "active";
      return;
    }
    if (this.docKind === "fragment") {
      throw new XaiopSyntaxError(
        "bare > after fragment bindings: declare anonymous root first with a leading >, or stay in fragment with >name",
        { line: this.lineNo },
      );
    }
    const cur = this.current();
    if (cur.kind === "array") {
      const obj = {};
      const arr = /** @type {unknown[]} */ (cur.value);
      arr.push(obj);
      this._notePush(arr);
      this.stack.push({
        kind: "object",
        value: obj,
        viaKey: null,
        viaIndex: arr.length - 1,
      });
      return;
    }
    if (cur.kind === "object") {
      // Already on an object: create-or-update — re-enter current (modify), do not nest.
      return;
    }
    throw new XaiopSyntaxError(
      "bare > creates an array element or root object; unexpected Cursor kind",
      { line: this.lineNo },
    );
  }

  createEnterAnonymousArray() {
    if (this.phase === "init" || this.docKind === "none") {
      this.root = [];
      this.docKind = "array";
      this.fragmentEntries = null;
      this.stack = [{ kind: "array", value: this.root }];
      this.phase = "active";
      return;
    }
    if (this.docKind === "fragment") {
      throw new XaiopSyntaxError(
        "bare - cannot open root array after fragment mode began; start the Stream with -",
        { line: this.lineNo },
      );
    }
    const cur = this.current();
    const arr = [];
    if (cur.kind === "array") {
      const parent = /** @type {unknown[]} */ (cur.value);
      parent.push(arr);
      this._notePush(parent);
      this.stack.push({
        kind: "array",
        value: arr,
        viaKey: null,
        viaIndex: parent.length - 1,
      });
      return;
    }
    throw new XaiopSyntaxError(
      "bare - opens a nested array element or root array; for a named array use >name-",
      { line: this.lineNo },
    );
  }

  /** @param {string} name */
  createEnterNamedObject(name) {
    if (this.phase === "init" || this.docKind === "none") {
      this.ensureFragmentRoot();
    } else if (this.docKind === "fragment" && this.stack.length === 0) {
      this.ensureFragmentRoot();
    }
    const cur = this.current();
    if (cur.kind === "array") {
      throw new XaiopSyntaxError(
        `>name while Cursor is inside an array (use < to leave array first): >${name}`,
        { line: this.lineNo },
      );
    }
    if (cur.kind === "scalar") {
      throw new XaiopSyntaxError(
        `>name is not valid on a scalar array element: >${name}`,
        { line: this.lineNo },
      );
    }
    const obj = /** @type {Record<string, unknown>} */ (cur.value);
    const existing = name === "__proto__" && !Object.hasOwn(obj, name) ? undefined : obj[name];
    if (
      existing !== undefined &&
      existing !== null &&
      typeof existing === "object" &&
      !Array.isArray(existing)
    ) {
      this.stack.push({
        kind: "object",
        value: /** @type {object} */ (existing),
        viaKey: name,
      });
      return;
    }
    const next = {};
    setJsonKey(obj, name, next);
    this.stack.push({ kind: "object", value: next, viaKey: name });
  }

  /** @param {string} name */
  createEnterNamedArray(name) {
    if (this.phase === "init" || this.docKind === "none") {
      this.ensureFragmentRoot();
    }
    const cur = this.current();
    if (cur.kind === "array") {
      throw new XaiopSyntaxError(
        `>name- while Cursor is inside an array (use < to leave first): >${name}-`,
        { line: this.lineNo },
      );
    }
    if (cur.kind === "scalar") {
      throw new XaiopSyntaxError(
        `>name- is not valid on a scalar array element: >${name}-`,
        { line: this.lineNo },
      );
    }
    const obj = /** @type {Record<string, unknown>} */ (cur.value);
    const existing = obj[name];
    // Align with >name objects: re-enter existing array (append); otherwise create.
    if (Array.isArray(existing)) {
      this.stack.push({ kind: "array", value: existing, viaKey: name });
      return;
    }
    const next = [];
    setJsonKey(obj, name, next);
    this.stack.push({ kind: "array", value: next, viaKey: name });
  }

  /**
   * @param {string} key
   * @param {unknown} value
   */
  writeContent(key, value) {
    if (this.phase === "init" || this.docKind === "none") {
      // Content at Root without `>` / `-` → fragment binding(s), not an outer `{}`
      this.ensureFragmentRoot();
    }
    const cur = this.current();
    if (cur.kind === "scalar") {
      throw new XaiopSyntaxError(
        "Content is not valid on a scalar array element (use & to delete or . to reset)",
        { line: this.lineNo },
      );
    }
    if (cur.kind === "array") {
      if (key === "") {
        const target = /** @type {unknown[]} */ (cur.value);
        target.push(value);
        this._notePush(target);
        return;
      }
      const target = /** @type {unknown[]} */ (cur.value);
      target.push({ [key]: value });
      this._notePush(target);
      return;
    }
    const obj = /** @type {Record<string, unknown>} */ (cur.value);
    if (key === "") {
      throw new XaiopSyntaxError(
        ":value scalar Content is only valid at array level",
        { line: this.lineNo },
      );
    }
    setJsonKey(obj, key, value);
  }

  /** @param {string} path */
  locatePath(path) {
    if (this.docKind === "none") {
      throw new XaiopSyntaxError("=path before any tree exists", {
        line: this.lineNo,
      });
    }
    if (!path) {
      throw new XaiopSyntaxError("empty = path", { line: this.lineNo });
    }
    if (pathHasTypedSegment(path, this.symbolKeys)) {
      const segments = splitTypedSegments(path, this.lineNo, "=", this.symbolKeys);
      this._locateTyped(path, segments);
      return;
    }
    const tree =
      this.docKind === "fragment" ? this.fragmentEntries : this.root;

    const segsOf = (p) =>
      p
        .split(">")
        .filter(Boolean)
        .map((s) => this._logicalName(s));

    let found = fuzzyFind(tree, segsOf(path));
    if (!found && this.compat) {
      const trimmed = path.trim();
      const cleared = path.replace(/\s+/g, "");

      // Retry 1: trim leading/trailing whitespace (e.g. `= siblings` → `siblings`)
      if (this.fixEnabled("locatePathTrim") && trimmed && trimmed !== path) {
        found = fuzzyFind(tree, segsOf(trimmed));
      }

      // Retry 2: strip all whitespace (e.g. `=child > inner` → `child>inner`)
      if (
        !found &&
        this.fixEnabled("locatePathStripSpaces") &&
        cleared &&
        cleared !== path &&
        cleared !== trimmed
      ) {
        found = fuzzyFind(tree, segsOf(cleared));
      }

      // Retry 3: `=siblings-` → locate `siblings` only if that value is an array
      // (LLM reused `>name-` create postfix on `=`). Prefer space-cleared path text.
      if (!found && this.fixEnabled("locatePathArraySuffix")) {
        const forSuffix =
          (this.fixEnabled("locatePathStripSpaces") && cleared) ||
          (this.fixEnabled("locatePathTrim") && trimmed) ||
          path;
        if (forSuffix.split(">").some((s) => s.length > 1 && s.endsWith("-"))) {
          found = fuzzyFindCompatArrayCreateSuffix(
            tree,
            segsOf(forSuffix),
          );
        }
      }
    }
    if (!found) {
      throw new XaiopSyntaxError(`=path not found: ${path}`, {
        line: this.lineNo,
      });
    }
    this.stack = found;
    this.phase = "active";
  }

  /**
   * `@path` — exact path from Root (no fuzzy search).
   * Missing segments are **created** as empty objects in the current document
   * (本相 create-or-enter). Existing object/array at a segment is entered;
   * scalar / wrong-type mid-path is overwritten with `{}`.
   * @param {string} path
   */
  exactEnter(path) {
    this.requireNotBroadcast("@");
    if (pathHasTypedSegment(path, this.symbolKeys)) {
      const segments = splitTypedSegments(path, this.lineNo, "@", this.symbolKeys);
      this._exactTyped(segments);
      return;
    }
    const segments = splitPathSegments(path, this.lineNo, "@", this.symbolKeys);
    if (this.docKind === "none") {
      this.ensureDocumentObjectRoot();
    }
    this.broadcastStacks = null;

    // Reset Cursor to document Root, then create-or-enter each segment.
    if (this.docKind === "fragment") {
      this.stack = [
        {
          kind: "fragment",
          value: /** @type {object} */ (this.fragmentEntries),
        },
      ];
    } else {
      this.stack = [
        {
          kind: Array.isArray(this.root) ? "array" : "object",
          value: /** @type {object|unknown[]} */ (this.root),
        },
      ];
    }
    this.phase = "active";

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const cur = this.current();
      if (cur.kind === "array") {
        throw new XaiopSyntaxError(
          `@path cannot descend by name while Cursor is inside an array: @${path}`,
          { line: this.lineNo },
        );
      }
      const obj = /** @type {Record<string, unknown>} */ (cur.value);
      const existing = seg === "__proto__" && !Object.hasOwn(obj, seg) ? undefined : obj[seg];
      const isLast = i === segments.length - 1;

      if (Array.isArray(existing)) {
        if (!isLast) {
          // Need named children further down — replace array with object.
          const next = {};
          setJsonKey(obj, seg, next);
          this.stack.push({ kind: "object", value: next, viaKey: seg });
        } else {
          this.stack.push({ kind: "array", value: existing, viaKey: seg });
        }
        continue;
      }

      if (
        existing !== undefined &&
        existing !== null &&
        typeof existing === "object"
      ) {
        this.stack.push({
          kind: "object",
          value: /** @type {object} */ (existing),
          viaKey: seg,
        });
        continue;
      }

      // Missing or scalar → create empty object and enter.
      const next = {};
      setJsonKey(obj, seg, next);
      this.stack.push({ kind: "object", value: next, viaKey: seg });
    }
  }

  /**
   * `!path` — complete path-fragment matches over the whole tree (outer prune);
   * enter broadcast multi-cursor mode.
   * @param {string} path
   */
  broadcastEnter(path) {
    if (this.docKind === "none") {
      throw new XaiopSyntaxError("!path before any tree exists", {
        line: this.lineNo,
      });
    }
    if (pathHasTypedSegment(path, this.symbolKeys)) {
      const segments = splitTypedSegments(path, this.lineNo, "!", this.symbolKeys);
      this._broadcastTyped(path, segments);
      return;
    }
    const segments = splitPathSegments(path, this.lineNo, "!", this.symbolKeys);
    const matches = [];
    const tree =
      this.docKind === "fragment" ? this.fragmentEntries : this.root;
    const rootKind =
      this.docKind === "fragment"
        ? /** @type {NodeKind} */ ("fragment")
        : Array.isArray(tree)
          ? /** @type {NodeKind} */ ("array")
          : /** @type {NodeKind} */ ("object");
    collectPathMatches(tree, rootKind, segments, matches);
    if (matches.length === 0) {
      throw new XaiopSyntaxError(`!path no match: ${path}`, {
        line: this.lineNo,
      });
    }
    this.broadcastStacks = matches.map((s) => s.slice());
    this.stack = this.broadcastStacks[0].slice();
    this.phase = "active";
  }

  /**
   * {@code ?} — array-local element select. See protocol hierarchy §12.5.
   * @param {string} raw
   */
  selectArrayElement(raw) {
    this.requireNotBroadcast("?");
    if (this.phase === "init" || this.docKind === "none" || this.stack.length === 0) {
      throw new XaiopSyntaxError("? requires an array Cursor", {
        line: this.lineNo,
      });
    }
    const cur = this.current();
    if (cur.kind !== "array") {
      throw new XaiopSyntaxError("? requires an array Cursor", {
        line: this.lineNo,
      });
    }
    const arr = /** @type {unknown[]} */ (cur.value);
    if (!raw) {
      throw new XaiopSyntaxError("empty ? selector", { line: this.lineNo });
    }
    let all = false;
    let rest = raw;
    if (rest.charCodeAt(0) === 42 /* * */) {
      all = true;
      rest = rest.slice(1);
    }
    /** @type {number[]} */
    let indices;
    /** Range is broadcast even when both ends are the same index. */
    let forceBroadcast = false;
    if (all) {
      if (rest.length === 0) {
        if (arr.length === 0) {
          throw new XaiopSyntaxError("? matched no array elements", {
            line: this.lineNo,
          });
        }
        indices = arr.map((_, i) => i);
      } else {
        indices = this._predicateIndices(arr, rest, raw, true);
      }
    } else if (rest.indexOf(":") !== -1) {
      indices = this._predicateIndices(arr, rest, raw, false);
    } else if (rest === "-1") {
      if (arr.length === 0) {
        throw new XaiopSyntaxError("? matched no array elements", {
          line: this.lineNo,
        });
      }
      indices = [arr.length - 1];
    } else if (isIndexSelector(rest)) {
      const i = Number(rest);
      if (i >= arr.length) {
        throw new XaiopSyntaxError(`? index out of range: ${rest}`, {
          line: this.lineNo,
        });
      }
      indices = [i];
    } else {
      const range = parseIndexRange(rest);
      if (range) {
        if (arr.length === 0 || range.a > range.b || range.b >= arr.length) {
          throw new XaiopSyntaxError(`? index out of range: ${rest}`, {
            line: this.lineNo,
          });
        }
        indices = [];
        for (let i = range.a; i <= range.b; i++) indices.push(i);
        forceBroadcast = true;
      } else if (rest.startsWith("'")) {
        const addr = rest.slice(1);
        if (!isValidAddress(addr)) {
          throw new XaiopSyntaxError(
            `invalid ? selector: ${JSON.stringify(raw)}`,
            { line: this.lineNo },
          );
        }
        const idx = this._addrIndex(arr, addr);
        if (idx < 0) {
          throw new XaiopSyntaxError(`? matched no array elements: ${raw}`, {
            line: this.lineNo,
          });
        }
        indices = [idx];
      } else {
        throw new XaiopSyntaxError(
          `invalid ? selector: ${JSON.stringify(raw)}`,
          { line: this.lineNo },
        );
      }
    }
    const broadcast = all || forceBroadcast || indices.length > 1;
    if (broadcast) {
      this.broadcastStacks = indices.map((i) => {
        const st = this.stack.slice();
        pushArrayElementFrame(st, arr, i);
        return st;
      });
      this.stack = this.broadcastStacks[0].slice();
    } else {
      pushArrayElementFrame(this.stack, arr, indices[0]);
    }
    this.phase = "active";
  }

  /**
   * Bare {@code &}: delete the current direct array element and land on the parent array.
   */
  deleteCurrentArrayElement() {
    const stacks = this.broadcastStacks ? this.broadcastStacks : [this.stack];
    /** @type {unknown[]|null} */
    let parentArr = null;
    /** @type {number[]} */
    const indices = [];
    for (let s = 0; s < stacks.length; s++) {
      const st = stacks[s];
      if (st.length < 2) {
        throw new XaiopSyntaxError(
          "bare & deletes the current array element (Cursor is not an array element)",
          { line: this.lineNo },
        );
      }
      const el = st[st.length - 1];
      const par = st[st.length - 2];
      if (par.kind !== "array") {
        throw new XaiopSyntaxError(
          "bare & deletes the current array element (Cursor is not an array element)",
          { line: this.lineNo },
        );
      }
      const arr = /** @type {unknown[]} */ (par.value);
      if (parentArr === null) parentArr = arr;
      else if (parentArr !== arr) {
        throw new XaiopSyntaxError(
          "bare & broadcast requires every Cursor to be an element of the same array",
          { line: this.lineNo },
        );
      }
      indices.push(arrayElementIndex(arr, el, this.lineNo));
    }
    const uniq = [...new Set(indices)].sort((a, b) => b - a);
    for (const i of uniq) {
      parentArr.splice(i, 1);
      this._noteRemove(parentArr, i);
    }
    const landed = stacks[0].slice(0, -1);
    this.broadcastStacks = null;
    this.stack = landed;
  }

  /**
   * `&path` — delete deepest key. Single Cursor: absolute from Root.
   * Broadcast: relative to each Cursor. Does not move Cursor.
   * @param {string} path
   */
  deleteAtPath(path) {
    if (pathHasTypedSegment(path, this.symbolKeys)) {
      const segments = splitTypedSegments(path, this.lineNo, "&", this.symbolKeys);
      this._deleteTyped(segments);
      return;
    }
    const segments = splitPathSegments(path, this.lineNo, "&", this.symbolKeys);

    if (this.broadcastStacks) {
      this.precheckBroadcastDelete(segments);
      this.runOnCursors(() => this.deleteRelative(segments));
      return;
    }

    this.deleteAbsolute(segments);
  }

  /**
   * @param {string[]} segments
   */
  precheckBroadcastDelete(segments) {
    if (!this.broadcastStacks) return;
    const stacks = this.broadcastStacks;
    for (let i = 0; i < stacks.length; i++) {
      this.stack = stacks[i].slice();
      this.precheckRelativeDelete(segments);
    }
    this.stack = stacks[0].slice();
  }

  /**
   * Absolute delete from document Root (single Cursor).
   * @param {string[]} segments
   */
  deleteAbsolute(segments) {
    if (this.docKind === "none") {
      return; // no-op: nothing to delete
    }
    if (this.docKind === "fragment") {
      throw new XaiopSyntaxError(
        "&path requires an object document root (fragment root is not allowed)",
        { line: this.lineNo },
      );
    }
    if (this.docKind === "array" || Array.isArray(this.root)) {
      throw new XaiopSyntaxError(
        "&path requires an object document root",
        { line: this.lineNo },
      );
    }
    const root = /** @type {Record<string, unknown>} */ (this.root);
    this.deleteFromObject(root, segments, /*relative*/ false);
  }

  /**
   * Relative delete from current Cursor (broadcast).
   * @param {string[]} segments
   */
  deleteRelative(segments) {
    const cur = this.current();
    if (cur.kind !== "object" && cur.kind !== "fragment") {
      throw new XaiopSyntaxError(
        "&path relative delete requires an object Cursor",
        { line: this.lineNo },
      );
    }
    const obj = /** @type {Record<string, unknown>} */ (cur.value);
    this.deleteFromObject(obj, segments, /*relative*/ true);
  }

  /**
   * Fail before mutate if relative delete would remove a node on the Cursor chain.
   * Missing target is allowed (no-op) — only chain conflicts error.
   * @param {string[]} segments
   */
  precheckRelativeDelete(segments) {
    const cur = this.current();
    if (cur.kind !== "object" && cur.kind !== "fragment") {
      throw new XaiopSyntaxError(
        "&path relative delete requires an object Cursor",
        { line: this.lineNo },
      );
    }
    let obj = /** @type {Record<string, unknown>} */ (cur.value);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
        return; // will no-op
      }
      const rec = /** @type {Record<string, unknown>} */ (obj);
      if (!Object.prototype.hasOwnProperty.call(rec, seg)) {
        return; // no-op
      }
      const next = rec[seg];
      if (i === segments.length - 1) {
        this.assertDeleteNotOnCursorChain(next);
        return;
      }
      if (next === null || typeof next !== "object" || Array.isArray(next)) {
        return;
      }
      obj = /** @type {Record<string, unknown>} */ (next);
    }
  }

  /**
   * @param {Record<string, unknown>} start
   * @param {string[]} segments
   * @param {boolean} _relative
   */
  deleteFromObject(start, segments, _relative) {
    let obj = start;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
        return; // no-op
      }
      const rec = /** @type {Record<string, unknown>} */ (obj);
      if (!Object.prototype.hasOwnProperty.call(rec, seg)) {
        return;
      }
      const next = rec[seg];
      if (next === null || typeof next !== "object" || Array.isArray(next)) {
        return; // cannot descend further — no-op
      }
      obj = /** @type {Record<string, unknown>} */ (next);
    }

    const last = segments[segments.length - 1];
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      return;
    }
    const rec = /** @type {Record<string, unknown>} */ (obj);
    if (!Object.prototype.hasOwnProperty.call(rec, last)) {
      return; // no-op
    }

    const target = rec[last];
    // Forbid deleting the document root value itself (defensive).
    if (target === this.root && segments.length === 0) {
      throw new XaiopSyntaxError("cannot delete document root", {
        line: this.lineNo,
      });
    }
    this.assertDeleteNotOnCursorChain(target);
    delete rec[last];
  }

  /**
   * Deleting a value that is the current Cursor node or any ancestor on the stack
   * is a syntax error (all modes).
   * @param {unknown} target
   */
  assertDeleteNotOnCursorChain(target) {
    if (target === null || typeof target !== "object") {
      return; // scalars / null cannot be stack frames
    }
    const stacks = this.broadcastStacks
      ? this.broadcastStacks
      : [this.stack];
    for (const st of stacks) {
      for (let i = 0; i < st.length; i++) {
        if (st[i].value === target) {
          throw new XaiopSyntaxError(
            "&path deletes a node on the Cursor chain",
            { line: this.lineNo },
          );
        }
      }
    }
  }

  /**
   * @param {unknown[]} arr
   * @param {string} rest
   * @param {string} raw
   * @param {boolean} all
   * @returns {number[]}
   */
  _predicateIndices(arr, rest, raw, all) {
    const colon = rest.indexOf(":");
    if (colon === -1) {
      throw new XaiopSyntaxError(`invalid ? selector: ${JSON.stringify(raw)}`, {
        line: this.lineNo,
      });
    }
    const key = this._logicalName(rest.slice(0, colon));
    if (!key) {
      throw new XaiopSyntaxError("empty ? predicate key", { line: this.lineNo });
    }
    assertName(key, this.lineNo, this.symbolKeys);
    const want = parseValue(rest.slice(colon + 1), this.lineNo);
    /** @type {number[]} */
    const indices = [];
    for (let i = 0; i < arr.length; i++) {
      const el = arr[i];
      if (
        el &&
        typeof el === "object" &&
        !Array.isArray(el) &&
        Object.prototype.hasOwnProperty.call(el, key) &&
        valuesMatch(el[key], want)
      ) {
        indices.push(i);
        if (!all) break;
      }
    }
    if (indices.length === 0) {
      throw new XaiopSyntaxError(`? matched no array elements: ${raw}`, {
        line: this.lineNo,
      });
    }
    return indices;
  }

  /** @returns {boolean} */
  _cursorsOnArray() {
    const stacks = this.broadcastStacks ? this.broadcastStacks : [this.stack];
    if (!stacks.length) return false;
    for (let i = 0; i < stacks.length; i++) {
      const st = stacks[i];
      if (!st.length || st[st.length - 1].kind !== "array") return false;
    }
    return true;
  }

  /**
   * @param {unknown[]} arr
   * @param {number} index
   */
  _addrAt(arr, index) {
    const list = this._elemAddrs.get(arr);
    if (!list || index < 0 || index >= list.length) return null;
    return list[index];
  }

  /**
   * @param {unknown[]} arr
   * @param {string} addr
   */
  _addrIndex(arr, addr) {
    const list = this._elemAddrs.get(arr);
    if (!list) return -1;
    const n = Math.min(list.length, arr.length);
    for (let i = 0; i < n; i++) if (list[i] === addr) return i;
    return -1;
  }

  /**
   * @param {unknown[]} arr
   * @param {string|null} [addr]
   */
  _notePush(arr, addr = null) {
    const list = this._elemAddrs.get(arr);
    if (list) {
      list.push(addr == null ? null : addr);
      return;
    }
    if (addr != null) {
      const created = new Array(arr.length).fill(null);
      created[arr.length - 1] = addr;
      this._elemAddrs.set(arr, created);
    }
  }

  /**
   * Value is already spliced in at `index`.
   * @param {unknown[]} arr
   * @param {number} index
   * @param {string|null} addr
   */
  _noteInsert(arr, index, addr) {
    let list = this._elemAddrs.get(arr);
    if (!list) {
      if (addr != null) {
        list = new Array(arr.length).fill(null);
        list[index] = addr;
        this._elemAddrs.set(arr, list);
      }
    } else {
      list.splice(index, 0, addr == null ? null : addr);
    }
    this._shiftVia(arr, index, 1);
  }

  /**
   * Value is already spliced out at `index`.
   * @param {unknown[]} arr
   * @param {number} index
   */
  _noteRemove(arr, index) {
    const list = this._elemAddrs.get(arr);
    if (list && index >= 0 && index < list.length) list.splice(index, 1);
    this._shiftVia(arr, index, -1);
  }

  /**
   * @param {unknown[]} arr
   * @param {number} index
   * @param {number} delta
   */
  _shiftVia(arr, index, delta) {
    /** @type {any[][]} */
    const stacks = [];
    const seenStack = new Set();
    const add = (st) => {
      if (st && !seenStack.has(st)) {
        seenStack.add(st);
        stacks.push(st);
      }
    };
    add(this.stack);
    if (this.broadcastStacks) {
      for (let i = 0; i < this.broadcastStacks.length; i++) add(this.broadcastStacks[i]);
    }
    const seenFrame = new Set();
    for (let s = 0; s < stacks.length; s++) {
      const st = stacks[s];
      for (let i = 1; i < st.length; i++) {
        const parent = st[i - 1];
        const fr = st[i];
        if (seenFrame.has(fr)) continue;
        if (parent.kind !== "array" || parent.value !== arr) continue;
        if (typeof fr.viaIndex !== "number") continue;
        seenFrame.add(fr);
        if (delta > 0) {
          if (fr.viaIndex >= index) fr.viaIndex += delta;
        } else if (fr.viaIndex > index) {
          fr.viaIndex += delta;
        }
      }
    }
  }

  /** @param {string} addr */
  _appendAddressedObject(addr) {
    if (!isValidAddress(addr)) {
      throw new XaiopSyntaxError(`invalid element address: ${JSON.stringify(addr)}`, {
        line: this.lineNo,
      });
    }
    const stacks = this.broadcastStacks ? this.broadcastStacks : [this.stack];
    /** @type {Map<unknown[], number>} */
    const counts = new Map();
    for (let i = 0; i < stacks.length; i++) {
      const st = stacks[i];
      const cur = st[st.length - 1];
      if (!cur || cur.kind !== "array") {
        throw new XaiopSyntaxError(">'addr requires an array Cursor", {
          line: this.lineNo,
        });
      }
      const arr = /** @type {unknown[]} */ (cur.value);
      if (this._addrIndex(arr, addr) >= 0) {
        throw new XaiopSyntaxError(`duplicate element address: ${JSON.stringify(addr)}`, {
          line: this.lineNo,
        });
      }
      counts.set(arr, (counts.get(arr) || 0) + 1);
    }
    for (const n of counts.values()) {
      if (n > 1) {
        throw new XaiopSyntaxError(`duplicate element address: ${JSON.stringify(addr)}`, {
          line: this.lineNo,
        });
      }
    }
    const apply = () => {
      const arr = /** @type {unknown[]} */ (this.current().value);
      const obj = {};
      arr.push(obj);
      this._notePush(arr, addr);
      this.stack.push({
        kind: "object",
        value: obj,
        viaKey: null,
        viaIndex: arr.length - 1,
      });
    };
    if (this.broadcastStacks === null) apply();
    else this.runOnCursors(apply);
  }

  /** @param {string} line */
  _appendAddressedScalar(line) {
    const body = line.slice(1);
    const sp = body.indexOf(" ");
    if (sp <= 0) {
      throw new XaiopSyntaxError(
        "addressed scalar requires one space after the address",
        { line: this.lineNo },
      );
    }
    const addr = body.slice(0, sp);
    if (!isValidAddress(addr)) {
      throw new XaiopSyntaxError(`invalid element address: ${JSON.stringify(addr)}`, {
        line: this.lineNo,
      });
    }
    const value = parseValue(body.slice(sp + 1), this.lineNo);
    const stacks = this.broadcastStacks ? this.broadcastStacks : [this.stack];
    /** @type {Map<unknown[], number>} */
    const counts = new Map();
    for (let i = 0; i < stacks.length; i++) {
      const st = stacks[i];
      const cur = st.length ? st[st.length - 1] : null;
      if (!cur || cur.kind !== "array") {
        throw new XaiopSyntaxError("'addr value requires an array Cursor", {
          line: this.lineNo,
        });
      }
      const arr = /** @type {unknown[]} */ (cur.value);
      if (this._addrIndex(arr, addr) >= 0) {
        throw new XaiopSyntaxError(`duplicate element address: ${JSON.stringify(addr)}`, {
          line: this.lineNo,
        });
      }
      counts.set(arr, (counts.get(arr) || 0) + 1);
    }
    for (const n of counts.values()) {
      if (n > 1) {
        throw new XaiopSyntaxError(`duplicate element address: ${JSON.stringify(addr)}`, {
          line: this.lineNo,
        });
      }
    }
    const apply = () => {
      const arr = /** @type {unknown[]} */ (this.current().value);
      arr.push(value);
      this._notePush(arr, addr);
    };
    if (this.broadcastStacks === null) apply();
    else this.runOnCursors(apply);
  }

  /** @param {string} line */
  _insertEmpty(line) {
    this.requireNotBroadcast("+");
    const body = line.slice(1);
    const q = body.indexOf("'");
    const nStr = q === -1 ? body : body.slice(0, q);
    const addr = q === -1 ? null : body.slice(q + 1);
    if (!isIndexSelector(nStr)) {
      throw new XaiopSyntaxError(`invalid insert index: ${JSON.stringify(line)}`, {
        line: this.lineNo,
      });
    }
    if (addr !== null && !isValidAddress(addr)) {
      throw new XaiopSyntaxError(`invalid element address: ${JSON.stringify(addr)}`, {
        line: this.lineNo,
      });
    }
    if (this.stack.length === 0 || this.current().kind !== "array") {
      throw new XaiopSyntaxError("+ requires an array Cursor", { line: this.lineNo });
    }
    const arr = /** @type {unknown[]} */ (this.current().value);
    const n = Number(nStr);
    if (n > arr.length) {
      throw new XaiopSyntaxError(`insert index out of range: ${nStr}`, {
        line: this.lineNo,
      });
    }
    if (addr !== null && this._addrIndex(arr, addr) >= 0) {
      throw new XaiopSyntaxError(`duplicate element address: ${JSON.stringify(addr)}`, {
        line: this.lineNo,
      });
    }
    const obj = {};
    arr.splice(n, 0, obj);
    this._noteInsert(arr, n, addr);
    this.stack.push({ kind: "object", value: obj, viaKey: null, viaIndex: n });
  }

  /** @param {string} line */
  _rename(line) {
    this.requireNotBroadcast("%");
    const body = line.slice(1);
    const gt = body.indexOf(">");
    if (gt <= 0 || gt !== body.lastIndexOf(">") || gt === body.length - 1) {
      throw new XaiopSyntaxError(`invalid rename: ${JSON.stringify(line)}`, {
        line: this.lineNo,
      });
    }
    const oldName = this._logicalName(body.slice(0, gt));
    const newName = this._logicalName(body.slice(gt + 1));
    assertName(oldName, this.lineNo, this.symbolKeys);
    assertName(newName, this.lineNo, this.symbolKeys);
    if (oldName === newName) {
      throw new XaiopSyntaxError("rename target is the same label", {
        line: this.lineNo,
      });
    }
    if (this.stack.length === 0) {
      throw new XaiopSyntaxError("% requires an object or fragment Cursor", {
        line: this.lineNo,
      });
    }
    const cur = this.current();
    if (cur.kind !== "object" && cur.kind !== "fragment") {
      throw new XaiopSyntaxError("% requires an object or fragment Cursor", {
        line: this.lineNo,
      });
    }
    const obj = /** @type {Record<string, unknown>} */ (cur.value);
    if (!Object.prototype.hasOwnProperty.call(obj, oldName)) {
      throw new XaiopSyntaxError(`rename source missing: ${JSON.stringify(oldName)}`, {
        line: this.lineNo,
      });
    }
    if (Object.prototype.hasOwnProperty.call(obj, newName)) {
      throw new XaiopSyntaxError(`rename target exists: ${JSON.stringify(newName)}`, {
        line: this.lineNo,
      });
    }
    const entries = Object.entries(obj);
    for (const k of Object.keys(obj)) delete obj[k];
    for (let i = 0; i < entries.length; i++) {
      const k = entries[i][0];
      setJsonKey(obj, k === oldName ? newName : k, entries[i][1]);
    }
    const stacks = this.broadcastStacks ? this.broadcastStacks : [this.stack];
    for (let s = 0; s < stacks.length; s++) {
      const st = stacks[s];
      for (let i = 1; i < st.length; i++) {
        if (st[i - 1].value === obj && st[i].viaKey === oldName) st[i].viaKey = newName;
      }
    }
  }

  /**
   * @param {string} line
   * @param {boolean} copy
   */
  _moveOrCopy(line, copy) {
    this.requireNotBroadcast(copy ? "^" : "~");
    const body = line.slice(1);
    const parts = body.split(">>");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new XaiopSyntaxError("move/copy requires exactly one >>", {
        line: this.lineNo,
      });
    }
    const op = copy ? "^" : "~";
    const srcSegs = splitTypedSegments(parts[0], this.lineNo, op, this.symbolKeys);
    const dstSegs = splitTypedSegments(parts[1], this.lineNo, op, this.symbolKeys);
    const src = this._resolveSource(srcSegs);
    const plan = this._planDest(dstSegs, src, copy);
    const carried = src.via.mode === "index" ? src.via.addr : null;
    if (!copy && carried) {
      if (plan.mode !== "index") {
        throw new XaiopSyntaxError("element address requires an array slot", {
          line: this.lineNo,
        });
      }
      const exist = this._addrIndex(plan.finalParent, carried);
      if (
        exist >= 0 &&
        !(plan.finalParent === src.parent && exist === src.via.index)
      ) {
        throw new XaiopSyntaxError(
          `duplicate element address: ${JSON.stringify(carried)}`,
          { line: this.lineNo },
        );
      }
    }
    plan.addr = copy ? null : carried;
    this._commitMove(src, plan, copy);
  }

  /** @returns {{ node: unknown, kind: string }} */
  _absRoot() {
    if (this.docKind !== "object" && this.docKind !== "array") {
      throw new XaiopSyntaxError(
        "absolute path requires an object or array document",
        { line: this.lineNo },
      );
    }
    return {
      node: this.root,
      kind: Array.isArray(this.root) ? "array" : "object",
    };
  }

  /**
   * @param {TypedSeg[]} segments
   */
  _resolveSource(segments) {
    const root = this._absRoot();
    let node = root.node;
    let kind = root.kind;
    /** @type {{ mode: string, key?: string, index?: number, addr: string|null }|null} */
    let via = null;
    /** @type {unknown} */
    let parent = null;
    for (let i = 0; i < segments.length; i++) {
      const last = i === segments.length - 1;
      const resolved = resolveAgainst(segments[i], kind);
      if (resolved.kind === "addr" && last) {
        throw new XaiopSyntaxError("move/copy final segment cannot be an address", {
          line: this.lineNo,
        });
      }
      if (resolved.kind === "index" || resolved.kind === "addr") {
        if (kind !== "array") {
          throw new XaiopSyntaxError("index requires an array", { line: this.lineNo });
        }
        const arr = /** @type {unknown[]} */ (node);
        const idx =
          resolved.kind === "index"
            ? resolved.index
            : this._addrIndex(arr, resolved.addr);
        if (idx < 0 || idx >= arr.length) {
          throw new XaiopSyntaxError("move/copy source missing", { line: this.lineNo });
        }
        parent = arr;
        via = { mode: "index", index: idx, addr: this._addrAt(arr, idx) };
        node = arr[idx];
        kind = jsonKind(node);
        continue;
      }
      if (kind === "array") {
        throw new XaiopSyntaxError("cannot descend a key through an array", {
          line: this.lineNo,
        });
      }
      if (kind !== "object") {
        throw new XaiopSyntaxError("cannot descend through a scalar", {
          line: this.lineNo,
        });
      }
      const obj = /** @type {Record<string, unknown>} */ (node);
      if (!Object.prototype.hasOwnProperty.call(obj, resolved.key)) {
        throw new XaiopSyntaxError("move/copy source missing", { line: this.lineNo });
      }
      parent = obj;
      via = { mode: "key", key: resolved.key, addr: null };
      node = obj[resolved.key];
      kind = jsonKind(node);
    }
    return { parent, via, value: node, kind };
  }

  /**
   * @param {TypedSeg[]} segments
   * @param {{ parent: any, via: any, value: unknown, kind: string }} src
   * @param {boolean} copy
   */
  _planDest(segments, src, copy) {
    const root = this._absRoot();
    let node = root.node;
    let kind = root.kind;
    /** @type {any[]} */
    const trail = [frameForValue(node, null, null)];
    /** @type {{ parent: any, key: string, value: Record<string, unknown> }[]} */
    const creates = [];
    const block = !copy && src.kind !== "scalar" ? src.value : null;
    const touch = (n) => {
      if (block !== null && n !== null && typeof n === "object" && containsNode(block, n)) {
        throw new XaiopSyntaxError("move into own subtree", { line: this.lineNo });
      }
    };
    for (let i = 0; i < segments.length; i++) {
      const last = i === segments.length - 1;
      touch(node);
      const resolved = resolveAgainst(segments[i], kind);
      if (!last && (resolved.kind === "index" || resolved.kind === "addr")) {
        if (kind !== "array") {
          throw new XaiopSyntaxError("index requires an array", { line: this.lineNo });
        }
        const arr = /** @type {unknown[]} */ (node);
        const idx =
          resolved.kind === "index"
            ? resolved.index
            : this._addrIndex(arr, resolved.addr);
        if (idx < 0 || idx >= arr.length) {
          throw new XaiopSyntaxError("move/copy path missing", { line: this.lineNo });
        }
        const el = arr[idx];
        const ek = jsonKind(el);
        if (ek === "scalar") {
          throw new XaiopSyntaxError("cannot descend through a scalar", {
            line: this.lineNo,
          });
        }
        touch(el);
        trail.push(frameForValue(el, null, idx));
        node = el;
        kind = ek;
        continue;
      }
      if (!last && resolved.kind === "key") {
        if (kind === "array") {
          throw new XaiopSyntaxError("cannot descend a key through an array", {
            line: this.lineNo,
          });
        }
        if (kind !== "object") {
          throw new XaiopSyntaxError("cannot descend through a scalar", {
            line: this.lineNo,
          });
        }
        const obj = /** @type {Record<string, unknown>} */ (node);
        if (!Object.prototype.hasOwnProperty.call(obj, resolved.key)) {
          const phantom = {};
          creates.push({ parent: obj, key: resolved.key, value: phantom });
          trail.push(frameForValue(phantom, resolved.key, null));
          node = phantom;
          kind = "object";
          continue;
        }
        const child = obj[resolved.key];
        const ck = jsonKind(child);
        if (ck === "scalar") {
          throw new XaiopSyntaxError("cannot descend through a scalar", {
            line: this.lineNo,
          });
        }
        if (ck === "array") {
          const next = resolveAgainst(segments[i + 1], "array");
          if (next.kind === "key") {
            throw new XaiopSyntaxError("cannot descend a key through an array", {
              line: this.lineNo,
            });
          }
          trail.push({ kind: "array", value: child, viaKey: resolved.key });
          node = child;
          kind = "array";
          continue;
        }
        touch(child);
        trail.push({ kind: "object", value: child, viaKey: resolved.key });
        node = child;
        kind = "object";
        continue;
      }
      if (resolved.kind === "addr") {
        throw new XaiopSyntaxError("move/copy final segment cannot be an address", {
          line: this.lineNo,
        });
      }
      if (resolved.kind === "index") {
        if (kind !== "array") {
          throw new XaiopSyntaxError("index requires an array", { line: this.lineNo });
        }
        const arr = /** @type {unknown[]} */ (node);
        if (resolved.index > arr.length) {
          throw new XaiopSyntaxError("move/copy index out of range", {
            line: this.lineNo,
          });
        }
        /** @type {any} */
        const plan = {
          creates,
          trail,
          finalParent: arr,
          mode: "index",
          index: resolved.index,
          sameArray: false,
          addr: null,
        };
        if (src.via.mode === "index" && src.parent === arr) {
          const si = src.via.index;
          const j = resolved.index;
          if (j === si || j === si + 1) {
            throw new XaiopSyntaxError("move/copy does not change position", {
              line: this.lineNo,
            });
          }
          plan.sameArray = true;
        }
        return plan;
      }
      if (kind === "array") {
        throw new XaiopSyntaxError("cannot descend a key through an array", {
          line: this.lineNo,
        });
      }
      if (kind !== "object") {
        throw new XaiopSyntaxError("cannot descend through a scalar", {
          line: this.lineNo,
        });
      }
      const obj = /** @type {Record<string, unknown>} */ (node);
      if (Object.prototype.hasOwnProperty.call(obj, resolved.key)) {
        throw new XaiopSyntaxError("move/copy target exists", { line: this.lineNo });
      }
      return {
        creates,
        trail,
        finalParent: obj,
        mode: "key",
        key: resolved.key,
        index: 0,
        sameArray: false,
        addr: null,
      };
    }
    throw new XaiopSyntaxError("move/copy path missing", { line: this.lineNo });
  }

  /**
   * @param {{ parent: any, via: any, value: unknown, kind: string }} src
   * @param {any} plan
   * @param {boolean} copy
   */
  _commitMove(src, plan, copy) {
    const value = copy ? cloneJson(src.value) : src.value;
    const addr = plan.addr;
    if (!copy) {
      if (src.via.mode === "key") delete src.parent[src.via.key];
      else {
        src.parent.splice(src.via.index, 1);
        this._noteRemove(src.parent, src.via.index);
      }
    }
    for (let i = 0; i < plan.creates.length; i++) {
      const c = plan.creates[i];
      setJsonKey(c.parent, c.key, c.value);
    }
    let landed = plan.index;
    if (!copy && plan.sameArray) {
      landed = plan.index > src.via.index ? plan.index - 1 : plan.index;
      for (let i = 1; i < plan.trail.length; i++) {
        const parent = plan.trail[i - 1];
        const fr = plan.trail[i];
        if (
          parent.value === src.parent &&
          typeof fr.viaIndex === "number" &&
          fr.viaIndex > src.via.index
        ) {
          fr.viaIndex -= 1;
        }
      }
    }
    if (plan.mode === "key") {
      setJsonKey(plan.finalParent, plan.key, value);
      const vk = jsonKind(value);
      this.stack =
        vk === "scalar"
          ? plan.trail.slice()
          : plan.trail.concat([frameForValue(value, plan.key, null)]);
    } else {
      plan.finalParent.splice(landed, 0, value);
      this._noteInsert(plan.finalParent, landed, addr);
      this.stack = plan.trail.concat([frameForValue(value, null, landed)]);
    }
    this.broadcastStacks = null;
    this.phase = "active";
  }

  /** @param {TypedSeg[]} segments */
  _exactTyped(segments) {
    const plan = this._planExact(segments);
    for (let i = 0; i < plan.edits.length; i++) {
      const e = plan.edits[i];
      if (e.op === "root") {
        this.root = e.value;
        this.docKind = "object";
        this.fragmentEntries = null;
      } else if (e.op === "set") {
        setJsonKey(e.obj, e.key, e.value);
      }
    }
    this.broadcastStacks = null;
    this.stack = plan.trail;
    this.phase = "active";
  }

  /** @param {TypedSeg[]} segments */
  _planExact(segments) {
    /** @type {{ op: string, value?: any, obj?: any, key?: string }[]} */
    const edits = [];
    let node;
    let kind;
    if (this.docKind === "none") {
      const first = resolveAgainst(segments[0], "object");
      if (first.kind === "index" || first.kind === "addr") {
        throw new XaiopSyntaxError("@ index requires an array", { line: this.lineNo });
      }
      node = {};
      kind = "object";
      edits.push({ op: "root", value: node });
    } else if (this.docKind === "fragment") {
      node = this.fragmentEntries;
      kind = "fragment";
    } else if (Array.isArray(this.root)) {
      node = this.root;
      kind = "array";
    } else {
      node = this.root;
      kind = "object";
    }
    /** @type {any[]} */
    const trail = [
      {
        kind: kind === "fragment" ? "fragment" : kind,
        value: node,
      },
    ];
    for (let i = 0; i < segments.length; i++) {
      const last = i === segments.length - 1;
      const resolved = resolveAgainst(segments[i], kind);
      if (resolved.kind === "index" || resolved.kind === "addr") {
        if (kind !== "array") {
          throw new XaiopSyntaxError("@ index requires an array", { line: this.lineNo });
        }
        const arr = /** @type {unknown[]} */ (node);
        const idx =
          resolved.kind === "index"
            ? resolved.index
            : this._addrIndex(arr, resolved.addr);
        if (idx < 0 || idx >= arr.length) {
          throw new XaiopSyntaxError(
            resolved.kind === "addr" ? "address not found" : "@ index out of range",
            { line: this.lineNo },
          );
        }
        const el = arr[idx];
        trail.push(frameForValue(el, null, idx));
        node = el;
        kind = jsonKind(el);
        continue;
      }
      if (kind === "array" || kind === "scalar") {
        throw new XaiopSyntaxError(
          "@path cannot descend by name while Cursor is inside an array",
          { line: this.lineNo },
        );
      }
      const obj = /** @type {Record<string, unknown>} */ (node);
      const key = resolved.key;
      assertName(key, this.lineNo, this.symbolKeys);
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        if (!last && nextWantsArraySlot(segments[i + 1])) {
          throw new XaiopSyntaxError("@ index requires an array", { line: this.lineNo });
        }
        const created = {};
        edits.push({ op: "set", obj, key, value: created });
        trail.push({ kind: "object", value: created, viaKey: key });
        node = created;
        kind = "object";
        continue;
      }
      const existing = obj[key];
      if (Array.isArray(existing)) {
        if (!last && nextWantsArraySlot(segments[i + 1])) {
          trail.push({ kind: "array", value: existing, viaKey: key });
          node = existing;
          kind = "array";
          continue;
        }
        if (!last) {
          const created = {};
          edits.push({ op: "set", obj, key, value: created });
          trail.push({ kind: "object", value: created, viaKey: key });
          node = created;
          kind = "object";
          continue;
        }
        trail.push({ kind: "array", value: existing, viaKey: key });
        node = existing;
        kind = "array";
        continue;
      }
      if (existing !== null && typeof existing === "object") {
        trail.push({ kind: "object", value: existing, viaKey: key });
        node = existing;
        kind = "object";
        continue;
      }
      if (!last && nextWantsArraySlot(segments[i + 1])) {
        throw new XaiopSyntaxError("@ index requires an array", { line: this.lineNo });
      }
      const created = {};
      edits.push({ op: "set", obj, key, value: created });
      trail.push({ kind: "object", value: created, viaKey: key });
      node = created;
      kind = "object";
    }
    return { edits, trail };
  }

  /**
   * @param {string} path
   * @param {TypedSeg[]} segments
   */
  _locateTyped(path, segments) {
    const tree = this.docKind === "fragment" ? this.fragmentEntries : this.root;
    const rootKind =
      this.docKind === "fragment"
        ? "fragment"
        : Array.isArray(tree)
          ? "array"
          : "object";
    const found = fuzzyTyped(this, tree, rootKind, segments, []);
    if (!found) {
      throw new XaiopSyntaxError(`=path not found: ${path}`, { line: this.lineNo });
    }
    this.stack = found;
    this.phase = "active";
  }

  /**
   * @param {string} path
   * @param {TypedSeg[]} segments
   */
  _broadcastTyped(path, segments) {
    const tree = this.docKind === "fragment" ? this.fragmentEntries : this.root;
    const rootKind =
      this.docKind === "fragment"
        ? "fragment"
        : Array.isArray(tree)
          ? "array"
          : "object";
    /** @type {any[][]} */
    const matches = [];
    collectTypedMatches(this, tree, rootKind, segments, matches, []);
    if (matches.length === 0) {
      throw new XaiopSyntaxError(`!path no match: ${path}`, { line: this.lineNo });
    }
    this.broadcastStacks = matches.map((s) => s.slice());
    this.stack = this.broadcastStacks[0].slice();
    this.phase = "active";
  }

  /** @param {TypedSeg[]} segments */
  _deleteTyped(segments) {
    if (this.broadcastStacks) {
      const stacks = this.broadcastStacks;
      const saved = this.stack;
      /** @type {any[]} */
      const plans = [];
      for (let i = 0; i < stacks.length; i++) {
        const st = stacks[i];
        const cur = st.length ? st[st.length - 1] : null;
        if (!cur || (cur.kind !== "object" && cur.kind !== "fragment" && cur.kind !== "array")) {
          plans.push({ op: "noop" });
          continue;
        }
        plans.push(this._planDelete(cur.value, cur.kind, segments));
      }
      this.stack = saved;
      for (let i = 0; i < plans.length; i++) this._assertDeletePlan(plans[i]);
      this._applyDeletePlans(plans);
      this.stack = stacks[0].slice();
      return;
    }
    if (this.docKind === "none") return;
    if (this.docKind === "fragment") {
      throw new XaiopSyntaxError(
        "&path requires an object document root (fragment root is not allowed)",
        { line: this.lineNo },
      );
    }
    const kind = Array.isArray(this.root) ? "array" : "object";
    const plan = this._planDelete(this.root, kind, segments);
    this._assertDeletePlan(plan);
    this._applyDeletePlans([plan]);
  }

  /**
   * @param {unknown} node
   * @param {string} kind
   * @param {TypedSeg[]} segments
   */
  _planDelete(node, kind, segments) {
    for (let i = 0; i < segments.length - 1; i++) {
      const step = this._deleteStep(node, kind, segments[i]);
      if (!step) return { op: "noop" };
      node = step.node;
      kind = step.kind;
    }
    const resolved = resolveAgainst(segments[segments.length - 1], kind);
    if (resolved.kind === "key") {
      if (
        (kind !== "object" && kind !== "fragment") ||
        !Object.prototype.hasOwnProperty.call(node, resolved.key)
      ) {
        return { op: "noop" };
      }
      const obj = /** @type {Record<string, unknown>} */ (node);
      return { op: "delKey", obj, key: resolved.key, target: obj[resolved.key] };
    }
    if (kind !== "array") return { op: "noop" };
    const arr = /** @type {unknown[]} */ (node);
    const idx =
      resolved.kind === "index" ? resolved.index : this._addrIndex(arr, resolved.addr);
    if (idx < 0 || idx >= arr.length) return { op: "noop" };
    return { op: "delIndex", arr, index: idx, target: arr[idx] };
  }

  /**
   * @param {unknown} node
   * @param {string} kind
   * @param {TypedSeg} seg
   */
  _deleteStep(node, kind, seg) {
    const resolved = resolveAgainst(seg, kind);
    if (resolved.kind === "index" || resolved.kind === "addr") {
      if (kind !== "array") return null;
      const arr = /** @type {unknown[]} */ (node);
      const idx =
        resolved.kind === "index" ? resolved.index : this._addrIndex(arr, resolved.addr);
      if (idx < 0 || idx >= arr.length) return null;
      const el = arr[idx];
      const ek = jsonKind(el);
      if (ek === "scalar") return null;
      return { node: el, kind: ek };
    }
    if (kind !== "object" && kind !== "fragment") return null;
    const obj = /** @type {Record<string, unknown>} */ (node);
    if (!Object.prototype.hasOwnProperty.call(obj, resolved.key)) return null;
    const child = obj[resolved.key];
    const ck = jsonKind(child);
    if (ck === "scalar") return null;
    return { node: child, kind: ck };
  }

  /** @param {any} plan */
  _assertDeletePlan(plan) {
    if (!plan || plan.op === "noop") return;
    if (plan.target !== null && typeof plan.target === "object") {
      this.assertDeleteNotOnCursorChain(plan.target);
      return;
    }
    if (plan.op !== "delIndex") return;
    const stacks = this.broadcastStacks ? this.broadcastStacks : [this.stack];
    for (let s = 0; s < stacks.length; s++) {
      const st = stacks[s];
      for (let i = 1; i < st.length; i++) {
        if (
          st[i - 1].kind === "array" &&
          st[i - 1].value === plan.arr &&
          st[i].viaIndex === plan.index
        ) {
          throw new XaiopSyntaxError("&path deletes a node on the Cursor chain", {
            line: this.lineNo,
          });
        }
      }
    }
  }

  /** @param {any[]} plans */
  _applyDeletePlans(plans) {
    /** @type {any[]} */
    const dels = [];
    for (let i = 0; i < plans.length; i++) {
      const p = plans[i];
      if (!p || p.op === "noop") continue;
      let dup = false;
      for (let j = 0; j < dels.length; j++) {
        const q = dels[j];
        if (p.op === "delKey" && q.op === "delKey" && q.obj === p.obj && q.key === p.key) dup = true;
        if (p.op === "delIndex" && q.op === "delIndex" && q.arr === p.arr && q.index === p.index) {
          dup = true;
        }
      }
      if (!dup) dels.push(p);
    }
    dels.sort((a, b) => {
      if (a.op === "delIndex" && b.op === "delIndex" && a.arr === b.arr) return b.index - a.index;
      return 0;
    });
    for (let i = 0; i < dels.length; i++) {
      const p = dels[i];
      if (p.op === "delKey") delete p.obj[p.key];
      else {
        p.arr.splice(p.index, 1);
        this._noteRemove(p.arr, p.index);
      }
    }
  }

  /**
   * Lines to re-enter current Cursor after `.` (cover-mode restore).
   * Named object/array keys only; anonymous / array-element frames → error.
   * @returns {string[]}
   */
  cursorRestoreLines() {
    if (this.broadcastStacks) {
      throw new XaiopSyntaxError(
        "cursor restore is not available while broadcast mode is active",
        { line: this.lineNo },
      );
    }
    /** @type {string[]} */
    const lines = [];
    for (let i = 1; i < this.stack.length; i++) {
      const frame = this.stack[i];
      const via = frame.viaKey;
      if (via == null || via === "") {
        throw new XaiopSyntaxError(
          "cannot restore Cursor after . (anonymous or array-element frame on stack)",
          { line: this.lineNo },
        );
      }
      if (frame.kind === "array") {
        lines.push(`>${via}-`);
      } else {
        lines.push(`>${via}`);
      }
    }
    return lines;
  }

  /**
   * Identity walk from the root frame. Fuzzy locate frames omit viaKey;
   * the child object is still found on its parent.
   * @returns {{ path: (string|number)[], kind: string, length: number }[]}
   */
  cursorInfos() {
    const stacks =
      this.broadcastStacks && this.broadcastStacks.length
        ? this.broadcastStacks
        : [this.stack];
    if (stacks.length === 1 && (!stacks[0] || stacks[0].length === 0)) {
      return [{ path: [], kind: "none", length: -1 }];
    }
    return stacks.map((st) => this._cursorInfo(st));
  }

  /**
   * @param {{ kind: NodeKind, value: unknown, viaKey?: string|null, viaIndex?: number }[]} stack
   */
  _cursorInfo(stack) {
    if (!stack || stack.length === 0) {
      return { path: [], kind: "none", length: -1 };
    }
    /** @type {(string|number)[]} */
    const path = [];
    for (let i = 1; i < stack.length; i++) {
      const parent = stack[i - 1];
      const child = stack[i];
      if (parent.kind === "array") {
        const arr = /** @type {unknown[]} */ (parent.value);
        let idx = child.viaIndex;
        if (
          typeof idx !== "number" ||
          idx < 0 ||
          idx >= arr.length ||
          !Object.is(arr[idx], child.value)
        ) {
          idx = child.kind === "scalar" ? -1 : arr.indexOf(child.value);
        }
        if (typeof idx !== "number" || idx < 0) {
          throw new XaiopSyntaxError("cursor path lost", { line: this.lineNo });
        }
        path.push(idx);
      } else {
        const obj = /** @type {Record<string, unknown>} */ (parent.value);
        let key = child.viaKey ?? null;
        if (!(key != null && Object.is(obj[key], child.value))) {
          key = null;
          for (const k of Object.keys(obj)) {
            if (Object.is(obj[k], child.value)) {
              key = k;
              break;
            }
          }
        }
        if (key == null) {
          throw new XaiopSyntaxError("cursor path lost", { line: this.lineNo });
        }
        path.push(key);
      }
    }
    const top = stack[stack.length - 1];
    const length =
      top.kind === "array" ? /** @type {unknown[]} */ (top.value).length : -1;
    return { path, kind: top.kind, length };
  }
}

/**
 * @param {string} source
 * @returns {string[]}
 */
function splitLines(source) {
  if (source.length === 0) return [];
  /** @type {string[]} */
  const lines = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (c === 10) {
      // LF (after optional CR already consumed with CRLF branch)
      lines.push(source.slice(start, i));
      start = i + 1;
    } else if (c === 13) {
      lines.push(source.slice(start, i));
      if (i + 1 < source.length && source.charCodeAt(i + 1) === 10) {
        start = i + 2;
        i++;
      } else {
        start = i + 1;
      }
    }
  }
  if (start < source.length) {
    lines.push(source.slice(start));
  }
  // A final newline does not create an extra empty Content record (drop trailing empties).
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/** @param {string} s */
function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/**
 * ASCII operator-line heads (content keys never start with these in STRICT).
 * `> < = ! & # . - @ ?`
 * @param {number} c char code
 */
function isOperatorHeadCode(c) {
  return (
    c === 62 || // >
    c === 60 || // <
    c === 61 || // =
    c === 33 || // !
    c === 38 || // &
    c === 35 || // #
    c === 46 || // .
    c === 45 || // -
    c === 64 || // @
    c === 63 // ?
  );
}

/**
 * Only LF/CR remain after `from` (trailing newline run at end of wire).
 * @param {string} source
 * @param {number} from
 */
function restOnlyEols(source, from) {
  for (let i = from; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (c !== 10 && c !== 13) return false;
  }
  return true;
}

/** Compare syntax errors ignoring the `line N:` prefix. */
function syntaxErrorKey(err) {
  return String(err.message || "").replace(/^line \d+:\s*/, "");
}

/**
 * @param {unknown} value
 * @returns {'object'|'array'|'scalar'}
 */
function jsonKind(value) {
  if (value === null || typeof value !== "object") return "scalar";
  return Array.isArray(value) ? "array" : "object";
}

/**
 * @param {unknown} value
 * @param {string|null} viaKey
 * @param {number|null} viaIndex
 */
function frameForValue(value, viaKey, viaIndex) {
  const fr = { kind: jsonKind(value), value };
  if (viaKey != null) fr.viaKey = viaKey;
  if (viaIndex != null) fr.viaIndex = viaIndex;
  return fr;
}

/** @param {string} addr */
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

/** @param {string} raw @returns {{ a: number, b: number }|null} */
function parseIndexRange(raw) {
  const dots = raw.indexOf("..");
  if (dots <= 0) return null;
  if (raw.indexOf("..", dots + 2) !== -1) return null;
  const a = raw.slice(0, dots);
  const b = raw.slice(dots + 2);
  if (!isIndexSelector(a) || !isIndexSelector(b)) return null;
  return { a: Number(a), b: Number(b) };
}

/**
 * @param {string} path
 * @param {boolean} symbolKeys
 */
export function pathHasTypedSegment(path, symbolKeys) {
  if (!path) return false;
  const parts = path.split(">");
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i];
    if (!raw) continue;
    if (symbolKeys && raw.charCodeAt(0) === 0x1f) continue;
    const c = raw.charCodeAt(0);
    if (c === 0x3f || c === 0x27) return true;
  }
  return false;
}

/**
 * @param {string} path
 * @param {number} lineNo
 * @param {string} op
 * @param {boolean} symbolKeys
 */
function splitTypedSegments(path, lineNo, op, symbolKeys) {
  if (!path) {
    throw new XaiopSyntaxError(`empty ${op} path`, { line: lineNo });
  }
  if (
    path.includes(">>") ||
    path.startsWith(">") ||
    path.endsWith(">") ||
    path.split(">").some((s) => s.length === 0)
  ) {
    throw new XaiopSyntaxError(`invalid ${op} path: ${JSON.stringify(path)}`, {
      line: lineNo,
    });
  }
  return path.split(">").map((raw) => classifyTypedSegment(raw, lineNo, op, symbolKeys));
}

/**
 * @param {string} raw
 * @param {number} lineNo
 * @param {string} op
 * @param {boolean} symbolKeys
 */
function classifyTypedSegment(raw, lineNo, op, symbolKeys) {
  if (symbolKeys && raw.charCodeAt(0) === 0x1f) {
    const key = raw.slice(1);
    assertName(key, lineNo, true);
    return { kind: "key", key };
  }
  if (raw.charCodeAt(0) === 0x3f) {
    const rest = raw.slice(1);
    if (!isIndexSelector(rest)) {
      throw new XaiopSyntaxError(
        `invalid ${op} path segment: ${JSON.stringify(raw)}`,
        { line: lineNo },
      );
    }
    return { kind: "index", index: Number(rest) };
  }
  if (raw.charCodeAt(0) === 0x27) return { kind: "quoted", text: raw };
  assertName(raw, lineNo, symbolKeys);
  return { kind: "key", key: raw };
}

/**
 * @param {{ kind: string, key?: string, index?: number, text?: string, addr?: string }} seg
 * @param {string} parentKind
 */
function resolveAgainst(seg, parentKind) {
  if (seg.kind === "index") return seg;
  if (seg.kind === "quoted") {
    const addr = seg.text.slice(1);
    if (parentKind === "array" && isValidAddress(addr)) return { kind: "addr", addr };
    return { kind: "key", key: seg.text };
  }
  return seg;
}

/** @param {{ kind: string, text?: string }|null|undefined} seg */
function nextWantsArraySlot(seg) {
  if (!seg) return false;
  if (seg.kind === "index") return true;
  if (seg.kind === "quoted" && isValidAddress(seg.text.slice(1))) return true;
  return false;
}

/**
 * @param {unknown} root
 * @param {unknown} target
 */
function containsNode(root, target) {
  if (root === target) return true;
  if (root === null || typeof root !== "object") return false;
  if (Array.isArray(root)) {
    for (let i = 0; i < root.length; i++) {
      if (containsNode(root[i], target)) return true;
    }
    return false;
  }
  const keys = Object.keys(root);
  for (let i = 0; i < keys.length; i++) {
    if (containsNode(/** @type {any} */ (root)[keys[i]], target)) return true;
  }
  return false;
}

/**
 * @param {any[]} trail
 * @param {any} frame
 */
function trailWith(trail, frame) {
  const last = trail.length ? trail[trail.length - 1] : null;
  if (last && last.value === frame.value && last.kind === frame.kind) return trail;
  return trail.concat([frame]);
}

/**
 * @param {any} parser
 * @param {unknown} node
 * @param {string} nodeKind
 * @param {any[]} segments
 * @param {any[]} trail
 */
function fuzzyTyped(parser, node, nodeKind, segments, trail) {
  if (!segments.length) return trail.length ? trail : null;
  const head = segments[0];
  const rest = segments.slice(1);
  const resolvedHead = resolveAgainst(head, nodeKind);
  if (resolvedHead.kind === "index" || resolvedHead.kind === "addr") {
    if (nodeKind !== "array") {
      throw new XaiopSyntaxError("= index requires an array", { line: parser.lineNo });
    }
    const arr = /** @type {unknown[]} */ (node);
    const idx =
      resolvedHead.kind === "index"
        ? resolvedHead.index
        : parser._addrIndex(arr, resolvedHead.addr);
    if (idx < 0 || idx >= arr.length) {
      throw new XaiopSyntaxError("= index out of range", { line: parser.lineNo });
    }
    const el = arr[idx];
    const base = trailWith(trail, { kind: "array", value: node });
    const elFrame = frameForValue(el, null, idx);
    if (!rest.length) return base.concat([elFrame]);
    const ek = jsonKind(el);
    if (ek === "scalar") {
      throw new XaiopSyntaxError("= index requires an array", { line: parser.lineNo });
    }
    return fuzzyTyped(parser, el, ek, rest, base.concat([elFrame]));
  }
  if (nodeKind === "array") {
    const frame = { kind: "array", value: node };
    for (let i = 0; i < /** @type {unknown[]} */ (node).length; i++) {
      const el = /** @type {unknown[]} */ (node)[i];
      if (el !== null && typeof el === "object") {
        const hit = fuzzyTyped(
          parser,
          el,
          jsonKind(el),
          segments,
          trailWith(trail, frame),
        );
        if (hit) return hit;
      }
    }
    return null;
  }
  if (node === null || typeof node !== "object") return null;
  const key = resolvedHead.key;
  const frame = {
    kind: nodeKind === "fragment" ? "fragment" : "object",
    value: node,
  };
  const nextTrail = trailWith(trail, frame);
  if (Object.prototype.hasOwnProperty.call(node, key)) {
    const child = /** @type {any} */ (node)[key];
    const ck = jsonKind(child);
    if (!rest.length) {
      if (ck === "object" || ck === "array") {
        return nextTrail.concat([{ kind: ck, value: child, viaKey: key }]);
      }
      return nextTrail;
    }
    if (ck === "object" || ck === "array") {
      const hit = fuzzyTyped(
        parser,
        child,
        ck,
        rest,
        nextTrail.concat([{ kind: ck, value: child, viaKey: key }]),
      );
      if (hit) return hit;
    }
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    const child = /** @type {any} */ (node)[keys[i]];
    if (child !== null && typeof child === "object") {
      const hit = fuzzyTyped(parser, child, jsonKind(child), segments, nextTrail);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * @param {any} parser
 * @param {any} parentFrame
 * @param {any[]} trail
 * @param {any[]} segments
 */
function tryExactTyped(parser, parentFrame, trail, segments) {
  /** @type {any[]} */
  const stack = trail.concat([parentFrame]);
  let node = parentFrame.value;
  let kind = parentFrame.kind;
  for (let i = 0; i < segments.length; i++) {
    const last = i === segments.length - 1;
    const resolved = resolveAgainst(segments[i], kind);
    if (resolved.kind === "index" || resolved.kind === "addr") {
      if (kind !== "array") return null;
      const arr = /** @type {unknown[]} */ (node);
      const idx =
        resolved.kind === "index" ? resolved.index : parser._addrIndex(arr, resolved.addr);
      if (idx < 0 || idx >= arr.length) return null;
      const el = arr[idx];
      stack.push(frameForValue(el, null, idx));
      if (last) return stack;
      const ek = jsonKind(el);
      if (ek === "scalar") return null;
      node = el;
      kind = ek;
      continue;
    }
    if (kind !== "object" && kind !== "fragment") return null;
    if (!Object.prototype.hasOwnProperty.call(node, resolved.key)) return null;
    const child = node[resolved.key];
    const ck = jsonKind(child);
    if (last) {
      if (ck === "scalar") return null;
      stack.push({ kind: ck, value: child, viaKey: resolved.key });
      return stack;
    }
    if (ck === "scalar") return null;
    stack.push({ kind: ck, value: child, viaKey: resolved.key });
    node = child;
    kind = ck;
  }
  return stack;
}

/**
 * @param {any} parser
 * @param {unknown} node
 * @param {string} nodeKind
 * @param {any[]} segments
 * @param {any[][]} out
 * @param {any[]} trail
 */
function collectTypedMatches(parser, node, nodeKind, segments, out, trail) {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node) || nodeKind === "array") {
    const frame = { kind: "array", value: node };
    const head = segments[0];
    const headIsSlot =
      head.kind === "index" ||
      (head.kind === "quoted" && isValidAddress(head.text.slice(1)));
    if (headIsSlot) {
      const hit = tryExactTyped(parser, frame, trail, segments);
      if (hit) out.push(hit);
    }
    for (let i = 0; i < node.length; i++) {
      const el = node[i];
      if (el !== null && typeof el === "object") {
        collectTypedMatches(parser, el, jsonKind(el), segments, out, trail.concat([frame]));
      }
    }
    return;
  }
  const frame = {
    kind: nodeKind === "fragment" ? "fragment" : "object",
    value: node,
  };
  const head = segments[0];
  const startKey = head.kind === "key" ? head.key : head.kind === "quoted" ? head.text : null;
  const matched =
    startKey != null && Object.prototype.hasOwnProperty.call(node, startKey)
      ? tryExactTyped(parser, frame, trail, segments)
      : null;
  if (matched) {
    out.push(matched);
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i] === startKey) continue;
      const child = /** @type {any} */ (node)[keys[i]];
      if (child !== null && typeof child === "object") {
        collectTypedMatches(
          parser,
          child,
          jsonKind(child),
          segments,
          out,
          trail.concat([frame]),
        );
      }
    }
    return;
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    const child = /** @type {any} */ (node)[keys[i]];
    if (child !== null && typeof child === "object") {
      collectTypedMatches(
        parser,
        child,
        jsonKind(child),
        segments,
        out,
        trail.concat([frame]),
      );
    }
  }
}

/** @param {string} s */
function isIndexSelector(s) {
  if (!s) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  if (s.length > 1 && s.charCodeAt(0) === 48) return false;
  return true;
}

function valuesMatch(a, b) {
  if (typeof a === "boolean" || typeof b === "boolean") return a === b;
  if (typeof a === "number" && typeof b === "number") return a === b;
  return Object.is(a, b);
}

/**
 * @param {{ kind: NodeKind, value: unknown, viaKey?: string|null, viaIndex?: number }[]} stack
 * @param {unknown[]} arr
 * @param {number} index
 */
function pushArrayElementFrame(stack, arr, index) {
  const el = arr[index];
  if (el !== null && typeof el === "object") {
    if (Array.isArray(el)) {
      stack.push({ kind: "array", value: el, viaKey: null, viaIndex: index });
    } else {
      stack.push({ kind: "object", value: el, viaKey: null, viaIndex: index });
    }
  } else {
    stack.push({ kind: "scalar", value: el, viaKey: null, viaIndex: index });
  }
}

/**
 * @param {unknown[]} arr
 * @param {{ kind: NodeKind, value: unknown, viaIndex?: number }} el
 * @param {number} lineNo
 */
function arrayElementIndex(arr, el, lineNo) {
  const vi = el.viaIndex;
  if (
    typeof vi === "number" &&
    vi >= 0 &&
    vi < arr.length &&
    Object.is(arr[vi], el.value)
  ) {
    return vi;
  }
  if (el.kind !== "scalar") {
    const idx = arr.indexOf(el.value);
    if (idx >= 0) return idx;
  } else if (typeof vi === "number" && vi >= 0 && vi < arr.length) {
    return vi;
  }
  throw new XaiopSyntaxError(
    "bare & deletes the current array element (element is no longer in the parent array)",
    { line: lineNo },
  );
}

/**
 * @param {string} name
 * @param {number} lineNo
 * @param {boolean} [symbolKeys]
 */
export function assertName(name, lineNo, symbolKeys = false) {
  if (!name || /\s/.test(name) || name.includes(":")) {
    throw new XaiopSyntaxError(`invalid label name: ${JSON.stringify(name)}`, {
      line: lineNo,
    });
  }
  if (!symbolKeys && (name.includes("@") || name.includes("&"))) {
    throw new XaiopSyntaxError(`invalid label name: ${JSON.stringify(name)}`, {
      line: lineNo,
    });
  }
}

/**
 * @param {string} path
 * @param {number} lineNo
 * @param {string} op
 * @returns {string[]}
 */
export function splitPathSegments(path, lineNo, op, symbolKeys = false) {
  if (!path) {
    throw new XaiopSyntaxError(`empty ${op} path`, { line: lineNo });
  }
  if (
    path.includes(">>") ||
    path.startsWith(">") ||
    path.endsWith(">") ||
    path.split(">").some((s) => s.length === 0)
  ) {
    throw new XaiopSyntaxError(`invalid ${op} path: ${JSON.stringify(path)}`, {
      line: lineNo,
    });
  }
  const segments = path.split(">").map((s) => decodeWireLabel(s, symbolKeys));
  for (const s of segments) assertName(s, lineNo, symbolKeys);
  return segments;
}

/**
 * Follow `segments` as consecutive object keys under `obj`.
 * @param {Record<string, unknown>} obj
 * @param {{ kind: NodeKind, value: object|unknown[] }} parentFrame
 * @param {{ kind: NodeKind, value: object|unknown[] }[]} trail
 * @param {string[]} segments
 * @returns {{ kind: NodeKind, value: object|unknown[] }[]|null}
 */
function tryExactDescend(obj, parentFrame, trail, segments) {
  if (!Object.prototype.hasOwnProperty.call(obj, segments[0])) return null;
  /** @type {{ kind: NodeKind, value: object|unknown[] }[]} */
  const stack = [...trail, parentFrame];
  let node = /** @type {unknown} */ (obj);
  for (const seg of segments) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      return null;
    }
    const cur = /** @type {Record<string, unknown>} */ (node);
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return null;
    const child = cur[seg];
    if (child === null || typeof child !== "object") return null;
    const kind = Array.isArray(child)
      ? /** @type {NodeKind} */ ("array")
      : /** @type {NodeKind} */ ("object");
    stack.push({ kind, value: /** @type {object|unknown[]} */ (child) });
    node = child;
  }
  return stack;
}

/**
 * Collect all complete path-fragment matches. When a match starts at a child key,
 * that child's subtree is not searched further (outer prune).
 *
 * @param {unknown} node
 * @param {NodeKind} nodeKind
 * @param {string[]} segments
 * @param {{ kind: NodeKind, value: object|unknown[] }[][]} out
 * @param {{ kind: NodeKind, value: object|unknown[] }[]} [trail]
 */
function collectPathMatches(node, nodeKind, segments, out, trail = []) {
  if (node === null || typeof node !== "object") return;

  if (Array.isArray(node) || nodeKind === "array") {
    const frame = {
      kind: /** @type {NodeKind} */ ("array"),
      value: /** @type {unknown[]} */ (node),
    };
    for (const el of /** @type {unknown[]} */ (node)) {
      if (el !== null && typeof el === "object") {
        const kind = Array.isArray(el)
          ? /** @type {NodeKind} */ ("array")
          : /** @type {NodeKind} */ ("object");
        collectPathMatches(el, kind, segments, out, [...trail, frame]);
      }
    }
    return;
  }

  const obj = /** @type {Record<string, unknown>} */ (node);
  const frame = {
    kind:
      nodeKind === "fragment"
        ? /** @type {NodeKind} */ ("fragment")
        : /** @type {NodeKind} */ ("object"),
    value: obj,
  };

  const matched = tryExactDescend(obj, frame, trail, segments);
  const startKey = segments[0];
  if (matched) {
    out.push(matched);
    for (const key of Object.keys(obj)) {
      if (key === startKey) continue;
      const child = obj[key];
      if (child !== null && typeof child === "object") {
        const kind = Array.isArray(child)
          ? /** @type {NodeKind} */ ("array")
          : /** @type {NodeKind} */ ("object");
        collectPathMatches(child, kind, segments, out, [...trail, frame]);
      }
    }
    return;
  }

  for (const key of Object.keys(obj)) {
    const child = obj[key];
    if (child !== null && typeof child === "object") {
      const kind = Array.isArray(child)
        ? /** @type {NodeKind} */ ("array")
        : /** @type {NodeKind} */ ("object");
      collectPathMatches(child, kind, segments, out, [...trail, frame]);
    }
  }
}

/**
 * @param {string} rawValue
 * @returns {unknown}
 */
function unescapeContent(payload, lineNo) {
  if (payload.indexOf("\\") === -1) return payload;
  let out = "";
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    if (c !== 92) {
      out += payload[i];
      continue;
    }
    if (i + 1 >= payload.length) {
      throw new XaiopSyntaxError("incomplete Content escape (trailing backslash)", {
        line: lineNo,
      });
    }
    const n = payload.charCodeAt(i + 1);
    if (n === 110) {
      out += "\n";
      i++;
    } else if (n === 114) {
      out += "\r";
      i++;
    } else if (n === 92) {
      out += "\\";
      i++;
    } else {
      throw new XaiopSyntaxError(
        `unknown Content escape \\${payload[i + 1]}`,
        { line: lineNo },
      );
    }
  }
  return out;
}

/**
 * @param {string} rawValue
 * @param {number} [lineNo]
 */
export function parseValue(rawValue, lineNo) {
  if (rawValue.length === 0) return rawValue;
  const c0 = rawValue.charCodeAt(0);
  let payload = rawValue;
  let forced = false;
  // Forced string: one or more spaces immediately after :
  if (c0 === 32) {
    let i = 1;
    while (i < rawValue.length && rawValue.charCodeAt(i) === 32) i++;
    payload = rawValue.slice(i);
    forced = true;
  }
  payload = unescapeContent(payload, lineNo);
  if (forced) return payload;
  if (payload === "true") return true;
  if (payload === "false") return false;
  if (payload === "null") return null;
  const p0 = payload.length ? payload.charCodeAt(0) : 0;
  // Fast reject: non-numeric heads cannot be int/float tokens.
  if (p0 === 43 || p0 === 45 || p0 === 46 || (p0 >= 48 && p0 <= 57)) {
    if (isIntToken(payload)) return Number(payload);
    if (isFloatToken(payload)) return Number(payload); // IEEE 754 binary64
  }
  return payload;
}

/** @param {string} s */
function isIntToken(s) {
  if (s.length === 0) return false;
  let i = 0;
  if (s[0] === "-" || s[0] === "+") i++;
  if (i >= s.length) return false;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/**
 * Float token (PROT-CONTENT §5.2): not int-only; fraction and/or exponent.
 * Parsed with ECMAScript Number (= IEEE 754 binary64). Hand-rolled — no RegExp
 * allocation per token (mirrors the former FLOAT_TOKEN_RE:
 * `^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$|^[+-]?\d+[eE][+-]?\d+$`).
 * @param {string} s
 */
function isFloatToken(s) {
  const n = s.length;
  if (n === 0) return false;
  let i = 0;
  let c = s.charCodeAt(0);
  if (c === 43 || c === 45) {
    i = 1;
    if (i >= n) return false;
    c = s.charCodeAt(i);
  }
  let sawDot = false;
  let sawDigit = false;
  if (c === 46) {
    // leading "."
    i++;
    if (i >= n) return false;
    c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
    sawDot = true;
    while (i < n) {
      c = s.charCodeAt(i);
      if (c < 48 || c > 57) break;
      sawDigit = true;
      i++;
    }
  } else {
    if (c < 48 || c > 57) return false;
    while (i < n) {
      c = s.charCodeAt(i);
      if (c < 48 || c > 57) break;
      sawDigit = true;
      i++;
    }
    if (i < n && s.charCodeAt(i) === 46) {
      sawDot = true;
      i++;
      while (i < n) {
        c = s.charCodeAt(i);
        if (c < 48 || c > 57) break;
        i++;
      }
    }
  }
  let sawExp = false;
  if (i < n) {
    c = s.charCodeAt(i);
    if (c === 101 || c === 69) {
      // e / E
      sawExp = true;
      i++;
      if (i < n) {
        c = s.charCodeAt(i);
        if (c === 43 || c === 45) i++;
      }
      if (i >= n) return false;
      c = s.charCodeAt(i);
      if (c < 48 || c > 57) return false;
      while (i < n) {
        c = s.charCodeAt(i);
        if (c < 48 || c > 57) break;
        i++;
      }
    }
  }
  if (i !== n || !sawDigit) return false;
  return sawDot || sawExp;
}

/**
 * @param {unknown} node
 * @param {string[]} segments
 * @param {{ kind: NodeKind, value: object|unknown[] }[]} [trail]
 * @returns {{ kind: NodeKind, value: object|unknown[] }[]|null}
 */
function fuzzyFind(node, segments, trail = []) {
  return fuzzyFindInner(node, segments, trail, false);
}

/**
 * Compat-only: a segment `name-` may match key `name` when that value is an array
 * (`>` create postfix reused on `=`). Never matches object/scalar under the stripped name.
 *
 * @param {unknown} node
 * @param {string[]} segments
 * @param {{ kind: NodeKind, value: object|unknown[] }[]} [trail]
 * @returns {{ kind: NodeKind, value: object|unknown[] }[]|null}
 */
function fuzzyFindCompatArrayCreateSuffix(node, segments, trail = []) {
  return fuzzyFindInner(node, segments, trail, true);
}

/**
 * @param {unknown} node
 * @param {string[]} segments
 * @param {{ kind: NodeKind, value: object|unknown[] }[]} trail
 * @param {boolean} allowArrayCreateSuffix
 * @returns {{ kind: NodeKind, value: object|unknown[] }[]|null}
 */
function fuzzyFindInner(node, segments, trail, allowArrayCreateSuffix) {
  if (segments.length === 0) return trail.length ? trail : null;
  if (node === null || typeof node !== "object") return null;

  if (Array.isArray(node)) {
    const frame = { kind: /** @type {NodeKind} */ ("array"), value: node };
    for (const el of node) {
      const hit = fuzzyFindInner(el, segments, [...trail, frame], allowArrayCreateSuffix);
      if (hit) return hit;
    }
    return null;
  }

  const obj = /** @type {Record<string, unknown>} */ (node);
  const frame = { kind: /** @type {NodeKind} */ ("object"), value: obj };
  const [head, ...rest] = segments;

  /** @param {string} key @param {unknown} child */
  const tryChild = (key, child) => {
    if (rest.length === 0) {
      if (child !== null && typeof child === "object") {
        const kind = Array.isArray(child) ? "array" : "object";
        return [
          ...trail,
          frame,
          { kind, value: /** @type {object|unknown[]} */ (child) },
        ];
      }
      return [...trail, frame];
    }
    if (child !== null && typeof child === "object") {
      return fuzzyFindInner(child, rest, [...trail, frame], allowArrayCreateSuffix);
    }
    return null;
  };

  if (Object.prototype.hasOwnProperty.call(obj, head)) {
    const hit = tryChild(head, obj[head]);
    if (hit) return hit;
  } else if (
    allowArrayCreateSuffix &&
    head.length > 1 &&
    head.endsWith("-")
  ) {
    const base = head.slice(0, -1);
    if (
      Object.prototype.hasOwnProperty.call(obj, base) &&
      Array.isArray(obj[base])
    ) {
      const hit = tryChild(base, obj[base]);
      if (hit) return hit;
    }
  }

  // fuzzy: search deeper for full segment match
  for (const key of Object.keys(obj)) {
    const child = obj[key];
    if (child !== null && typeof child === "object") {
      const hit = fuzzyFindInner(
        child,
        segments,
        [...trail, frame],
        allowArrayCreateSuffix,
      );
      if (hit) return hit;
    }
  }
  return null;
}
