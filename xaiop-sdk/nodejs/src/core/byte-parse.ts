// @ts-nocheck
/**
 * Byte-level consumer. The sealed wire is unchanged.
 *
 * Structure lines commit at the physical newline (`>name` may still grow a
 * trailing `-`). Content bytes after the first colon are delivered before
 * that newline; typing still waits for the newline.
 *
 * `walk` keeps a key stack and rejects address operators (`= @ ! ? &`).
 * `addressable` feeds each finished line to {@link LiveXaiopParser}.
 */
import { decodeWireLabel } from "./label-escape.js";
import { classifyLine, LINE_KIND } from "./line-intercept.js";
import {
  LiveXaiopParser,
  parseValue,
  XaiopSyntaxError,
} from "./parse.js";

export const BYTE_MODE = Object.freeze({
  WALK: "walk",
  ADDRESSABLE: "addressable",
});

export const SINK_MODE = Object.freeze({
  APPEND: "append",
  REPLACE: "replace",
  CLONE: "clone",
});

/** Built-in error policies. Valid only when a decide hook is called with `when: "error"`. */
const DECIDE_STRUCTURE = Object.freeze({ preset: "structure" });
const DECIDE_GUESS = Object.freeze({ preset: "guess" });

/**
 * Ask the parser to run the structure recover policy for this error.
 * @param {{ when?: string }} ctx
 */
export function decideStructure(ctx) {
  if (!ctx || ctx.when !== "error") return undefined;
  return DECIDE_STRUCTURE;
}

/**
 * Ask the parser to run the guess recover policy for this error.
 * @param {{ when?: string }} ctx
 */
export function decideGuess(ctx) {
  if (!ctx || ctx.when !== "error") return undefined;
  return DECIDE_GUESS;
}

const ADDRESS_HEADS = new Set(["=", "@", "!", "?", "&"]);

export class XaiopByteError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, line?: number }} [meta]
   */
  constructor(message, meta = {}) {
    const line = meta.line;
    super(line != null ? `line ${line}: ${message}` : message);
    this.name = "XaiopByteError";
    this.code = meta.code || "syntax";
    this.line = line ?? null;
  }
}

/**
 * @param {string} message
 */
function stripLinePrefix(message) {
  return String(message).replace(/^line \d+: /, "");
}

function isOperatorHead(cp) {
  return (
    cp === 62 ||
    cp === 60 ||
    cp === 61 ||
    cp === 33 ||
    cp === 38 ||
    cp === 35 ||
    cp === 46 ||
    cp === 45 ||
    cp === 64 ||
    cp === 63
  );
}

/** `+ ~ ^ % '` join the line-start set. A colon on that line is still content. */
function isDeferredOpHead(cp) {
  return cp === 43 || cp === 126 || cp === 94 || cp === 37 || cp === 39;
}

function isLineStartByte(cp) {
  return isOperatorHead(cp) || isDeferredOpHead(cp);
}

function isSdkControlLine(line) {
  return line.length >= 2 && line.charCodeAt(0) === 35 && line.charCodeAt(1) === 33;
}

/**
 * @param {string} name
 * @param {boolean} symbolKeys
 * @param {number} line
 */
function assertName(name, symbolKeys, line) {
  if (!name || /\s/.test(name) || name.includes(":")) {
    throw new XaiopSyntaxError(`invalid label name: ${JSON.stringify(name)}`, {
      line,
    });
  }
  if (!symbolKeys && (name.includes("@") || name.includes("&"))) {
    throw new XaiopSyntaxError(`invalid label name: ${JSON.stringify(name)}`, {
      line,
    });
  }
}

function objNode() {
  return { t: "object", c: new Map() };
}

function arrNode() {
  return { t: "array", a: [] };
}

function scalarNode() {
  return { t: "scalar" };
}

class WalkCursor {
  /**
   * @param {boolean} symbolKeys
   */
  constructor(symbolKeys) {
    this.symbolKeys = symbolKeys;
    /** @type {'none'|'object'|'array'|'fragment'} */
    this.docKind = "none";
    this.root = null;
    /** @type {{ node: any, key: string|null, index: number|null }[]} */
    this.stack = [];
  }

  path() {
    /** @type {(string|number)[]} */
    const segs = [];
    for (const fr of this.stack) {
      if (fr.key != null) segs.push(fr.key);
      if (fr.index != null) segs.push(fr.index);
    }
    return segs;
  }

  infos() {
    if (this.stack.length === 0) {
      return [{ path: [], kind: "none", length: -1 }];
    }
    const top = this.stack[this.stack.length - 1];
    let kind = top.node.t;
    if (this.docKind === "fragment" && this.stack.length === 1) kind = "fragment";
    const length = top.node.t === "array" ? top.node.a.length : -1;
    return [{ path: this.path(), kind, length }];
  }

  /**
   * @param {number} line
   */
  _line(line) {
    return line;
  }

  ensureFragment(line) {
    if (this.docKind === "object" || this.docKind === "array") return;
    if (this.docKind !== "fragment") {
      this.docKind = "fragment";
      this.root = objNode();
      this.stack = [{ node: this.root, key: null, index: null }];
    }
    if (this.stack.length === 0) {
      this.stack = [{ node: this.root, key: null, index: null }];
    }
  }

  current(line) {
    if (this.stack.length === 0) {
      throw new XaiopSyntaxError("Cursor is at Root with no container", {
        line,
      });
    }
    return this.stack[this.stack.length - 1];
  }

  popOnly(line) {
    if (this.stack.length <= 1) {
      throw new XaiopSyntaxError("< at Root is illegal", { line });
    }
    this.stack.pop();
  }

  resetToRoot() {
    if (this.docKind === "none") {
      this.stack = [];
      return;
    }
    this.stack = [{ node: this.root, key: null, index: null }];
  }

  createEnterAnonymousObject(line) {
    if (this.docKind === "none") {
      this.root = objNode();
      this.docKind = "object";
      this.stack = [{ node: this.root, key: null, index: null }];
      return;
    }
    if (this.docKind === "fragment") {
      throw new XaiopSyntaxError(
        "bare > after fragment bindings: declare anonymous root first with a leading >, or stay in fragment with >name",
        { line },
      );
    }
    const cur = this.current(line);
    if (cur.node.t === "array") {
      const idx = cur.node.a.length;
      const child = objNode();
      cur.node.a.push(child);
      this.stack.push({ node: child, key: null, index: idx });
      return;
    }
    if (cur.node.t === "object") return;
    throw new XaiopSyntaxError(
      "bare > creates an array element or root object; unexpected Cursor kind",
      { line },
    );
  }

  createEnterAnonymousArray(line) {
    if (this.docKind === "none") {
      this.root = arrNode();
      this.docKind = "array";
      this.stack = [{ node: this.root, key: null, index: null }];
      return;
    }
    if (this.docKind === "fragment") {
      throw new XaiopSyntaxError(
        "bare - cannot open root array after fragment mode began; start the Stream with -",
        { line },
      );
    }
    const cur = this.current(line);
    if (cur.node.t === "array") {
      const idx = cur.node.a.length;
      const child = arrNode();
      cur.node.a.push(child);
      this.stack.push({ node: child, key: null, index: idx });
      return;
    }
    throw new XaiopSyntaxError(
      "bare - opens a nested array element or root array; for a named array use >name-",
      { line },
    );
  }

  createEnterNamedObject(name, line) {
    if (this.docKind === "none" || (this.docKind === "fragment" && this.stack.length === 0)) {
      this.ensureFragment(line);
    }
    const cur = this.current(line);
    if (cur.node.t === "array") {
      throw new XaiopSyntaxError(
        `>name while Cursor is inside an array (use < to leave array first): >${name}`,
        { line },
      );
    }
    const existing = cur.node.c.get(name);
    if (existing && existing.t === "object") {
      this.stack.push({ node: existing, key: name, index: null });
      return;
    }
    const next = objNode();
    cur.node.c.set(name, next);
    this.stack.push({ node: next, key: name, index: null });
  }

  createEnterNamedArray(name, line) {
    if (this.docKind === "none") this.ensureFragment(line);
    const cur = this.current(line);
    if (cur.node.t === "array") {
      throw new XaiopSyntaxError(
        `>name- while Cursor is inside an array (use < to leave first): >${name}-`,
        { line },
      );
    }
    const existing = cur.node.c.get(name);
    if (existing && existing.t === "array") {
      this.stack.push({ node: existing, key: name, index: null });
      return;
    }
    const next = arrNode();
    cur.node.c.set(name, next);
    this.stack.push({ node: next, key: name, index: null });
  }

  /**
   * @param {string} key logical key
   * @param {number} line
   */
  applyContent(key, line) {
    if (this.docKind === "none") this.ensureFragment(line);
    const cur = this.current(line);
    if (cur.node.t === "scalar") {
      throw new XaiopSyntaxError(
        "Content is not valid on a scalar array element (use & to delete or . to reset)",
        { line },
      );
    }
    if (cur.node.t === "array") {
      cur.node.a.push(scalarNode());
      return;
    }
    if (key === "") {
      throw new XaiopSyntaxError(
        ":value scalar Content is only valid at array level",
        { line },
      );
    }
    cur.node.c.set(key, scalarNode());
  }

  /**
   * @param {string} line
   * @param {number} lineNo
   */
  applyStructure(line, lineNo) {
    if (line.length === 0) {
      throw new XaiopSyntaxError("empty line is a Content syntax error", {
        line: lineNo,
      });
    }
    const head = line.charCodeAt(0);
    if (!isOperatorHead(head)) {
      throw new XaiopSyntaxError(
        `Bare Label or unknown line form: ${JSON.stringify(line)}`,
        { line: lineNo },
      );
    }
    if (head === 35) return;
    if (line === ".") {
      this.resetToRoot();
      return;
    }
    if (line === "<") {
      this.popOnly(lineNo);
      return;
    }
    if (head === 60 && line.length > 1) {
      const name = decodeWireLabel(line.slice(1), this.symbolKeys);
      assertName(name, this.symbolKeys, lineNo);
      this.popOnly(lineNo);
      this.createEnterNamedObject(name, lineNo);
      return;
    }
    if (ADDRESS_HEADS.has(line[0])) {
      throw new XaiopByteError(`walk mode rejects ${line[0]}`, {
        code: "address-operator",
        line: lineNo,
      });
    }
    if (line === ">") {
      this.createEnterAnonymousObject(lineNo);
      return;
    }
    if (line === "-") {
      this.createEnterAnonymousArray(lineNo);
      return;
    }
    if (head === 62 && line.length > 2 && line.endsWith("-")) {
      const name = decodeWireLabel(line.slice(1, -1), this.symbolKeys);
      assertName(name, this.symbolKeys, lineNo);
      this.createEnterNamedArray(name, lineNo);
      return;
    }
    if (head === 62 && line.length > 1) {
      if (line.includes(">>")) {
        throw new XaiopSyntaxError("same-symbol stacking >> is forbidden", {
          line: lineNo,
        });
      }
      const name = line.slice(1);
      if (name.includes(">")) {
        const parts = name.split(">").map((p) => decodeWireLabel(p, this.symbolKeys));
        for (const p of parts) assertName(p, this.symbolKeys, lineNo);
        for (const p of parts) this.createEnterNamedObject(p, lineNo);
        return;
      }
      const logical = decodeWireLabel(name, this.symbolKeys);
      assertName(logical, this.symbolKeys, lineNo);
      this.createEnterNamedObject(logical, lineNo);
      return;
    }
    throw new XaiopSyntaxError(
      `Bare Label or unknown line form: ${JSON.stringify(line)}`,
      { line: lineNo },
    );
  }
}

/**
 * @param {unknown} value
 * @param {string} raw
 */
function contentChars(value, raw) {
  if (typeof value === "string") return value.length;
  return raw.length;
}

function positiveLimit(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

export class XaiopByteParser {
  /**
   * @param {{
   *   mode?: "walk"|"addressable",
   *   symbolKeys?: boolean,
   *   demuxControl?: boolean,
   *   recover?: "off"|"structure"|"guess",
   *   lineLimit?: number,
   *   treeLimit?: number,
   *   onLimit?: Function|Function[],
   * }} [options]
   */
  constructor(options = {}) {
    const mode = options.mode === BYTE_MODE.ADDRESSABLE || options.mode === "addressable"
      ? "addressable"
      : "walk";
    this.mode = mode;
    this.symbolKeys = options.symbolKeys === true;
    this.demuxControl = options.demuxControl === true;
    this.recover =
      options.recover === "structure" || options.recover === "guess"
        ? options.recover
        : "off";
    /** @type {any[]} */
    this.events = [];
    this.completed = 0;
    this.failed = false;
    this.finished = false;
    this.state = "line";
    /** @type {string[]} */
    this.lineParts = [];
    /** @type {string[]} */
    this.pendingParts = [];
    this.holdSlash = false;
    this.skipLf = false;
    this.open = null;
    this.expectBody = false;
    this.controlHeader = null;
    /** Newline at line-start. Confirmed only if a later line begins; trailing ones are dropped. */
    this.pendingEmpty = false;
    /** Phantom enters still to close. 0 means normal parsing. */
    this.skipDepth = 0;
    /** Structure mode: this line is abandoned at the next newline. */
    this.poison = false;
    /** @type {Uint8Array} */
    this.bom = new Uint8Array();
    this.bomDone = false;
    this.decoder = new TextDecoder("utf-8", {
      fatal: this.recover !== "guess",
      ignoreBOM: true,
    });
    this.walk = new WalkCursor(this.symbolKeys);
    this.live =
      mode === "addressable"
        ? new LiveXaiopParser({ symbolKeys: this.symbolKeys })
        : null;
    /** @type {Function[]} */
    this._deciders = [];
    /** Decoded content-text pieces for the open line, after the decide hook. */
    /** @type {(string|null)[]} */
    this._textPieces = [];
    this._textTouched = false;
    /** @type {string[]} */
    this._wire = [];
    this._retainWire = false;
    this._skipRest = false;
    this._inDecide = false;
    /** Keep every event on `events`. Default off: each push/finish drops its batch after returning it. */
    this.retainEvents = options.retainEvents === true;
    /** @type {(string|number)[][]|null} null = whole document */
    this._watches = null;
    this._forceAll = false;
    this._omitDepth = 0;
    /** Decoded characters of the open content line. */
    this._lineLen = 0;
    /** Characters currently held in the addressable tree. */
    this._treeLen = 0;
    /** @type {Map<string, number>} */
    this._treeAt = new Map();
    this._lineLimit = positiveLimit(options.lineLimit);
    this._treeLimit = positiveLimit(options.treeLimit);
    /** @type {Function[]} */
    this._limitHooks = [];
    this._lineArmed = true;
    this._treeArmed = true;
    this._inLimit = false;
    /** @type {any[][]} */
    this._noticePaths = [];
    if (options.onLimit) {
      const init = Array.isArray(options.onLimit) ? options.onLimit : [options.onLimit];
      for (let i = 0; i < init.length; i++) {
        if (typeof init[i] === "function") this._limitHooks.push(init[i]);
      }
    }
  }

  /** Keep the event log for later reads of `events`. */
  retainEventsLog() {
    this.retainEvents = true;
    return this;
  }

  /**
   * Materialize and emit only this path and its ancestors.
   * Ignored after {@link watchAll}.
   * @param {(string|number)[]} path
   */
  watch(path) {
    if (this._forceAll) return this;
    if (!Array.isArray(path)) throw new TypeError("watch path must be a segment list");
    if (!this._watches) this._watches = [];
    this._watches.push(path.slice());
    return this;
  }

  /** Emit and materialize the whole document even if paths were watched. */
  /** Open-line decoded length that notifies `onLimit` once per crossing. */
  lineLimit(limit) {
    this._lineLimit = positiveLimit(limit);
    this._noteLimit("line");
    return this;
  }

  /** Materialized-tree length that notifies `onLimit` once per crossing. */
  treeLimit(limit) {
    this._treeLimit = positiveLimit(limit);
    this._noteLimit("tree");
    return this;
  }

  /**
   * @param {(notice: { kind: "line"|"tree", length: number, limit: number, paths: any[][] }) => void} fn
   */
  onLimit(fn) {
    if (typeof fn !== "function") throw new TypeError("onLimit requires a function");
    this._limitHooks.push(fn);
    this._noteLimit("line");
    this._noteLimit("tree");
    return this;
  }

  clearLimit() {
    this._lineLimit = 0;
    this._treeLimit = 0;
    this._limitHooks = [];
    this._lineArmed = true;
    this._treeArmed = true;
    return this;
  }

  /**
   * @param {any[]|null} path
   * @param {number} size
   */
  _accountTree(path, size) {
    if (this.mode !== "addressable") return;
    if (path) {
      const id = JSON.stringify(path);
      const prev = this._treeAt.get(id) || 0;
      this._treeAt.set(id, size);
      this._treeLen += size - prev;
      this._noticePaths = [path.slice()];
    } else {
      this._treeLen += size;
      this._noticePaths = this._cursorPaths();
    }
    this._noteLimit("tree");
  }

  _cursorPaths() {
    if (this.live) return this.live.cursorInfos().map((info) => info.path.slice());
    return [this.walk.path()];
  }

  /** @param {"line"|"tree"} kind */
  _noteLimit(kind) {
    if (this._inLimit) return;
    const limit = kind === "line" ? this._lineLimit : this._treeLimit;
    const length = kind === "line" ? this._lineLen : this._treeLen;
    if (limit <= 0 || this._limitHooks.length === 0) return;
    if (length < limit) {
      if (kind === "line") this._lineArmed = true;
      else this._treeArmed = true;
      return;
    }
    const armed = kind === "line" ? this._lineArmed : this._treeArmed;
    if (!armed) return;
    if (kind === "line") this._lineArmed = false;
    else this._treeArmed = false;
    const paths =
      kind === "line"
        ? this.open
          ? this.open.paths.map((p) => p.slice())
          : this._cursorPaths()
        : this._noticePaths.map((p) => p.slice());
    const notice = { kind, length, limit, paths };
    this._inLimit = true;
    try {
      const hooks = this._limitHooks.slice();
      for (let i = 0; i < hooks.length; i++) hooks[i](notice);
    } finally {
      this._inLimit = false;
      const now = kind === "line" ? this._lineLen : this._treeLen;
      const lim = kind === "line" ? this._lineLimit : this._treeLimit;
      if (now < lim) {
        if (kind === "line") this._lineArmed = true;
        else this._treeArmed = true;
      }
    }
  }

  watchAll() {
    this._forceAll = true;
    this._watches = null;
    this._omitDepth = 0;
    return this;
  }

  /**
   * Decide hook. `string` rewrites, `null` drops, `undefined` keeps.
   * `when` is `"text"`, `"line"`, or `"error"`.
   * @param {(ctx: any) => string|null|undefined|typeof DECIDE_STRUCTURE|typeof DECIDE_GUESS} fn
   */
  onDecide(fn) {
    if (typeof fn !== "function") throw new TypeError("onDecide requires a function");
    this._deciders.push(fn);
    return this;
  }

  /** @returns {this} */
  clearDecide() {
    this._deciders = [];
    return this;
  }

  /**
   * Keep lines that were actually committed, so a stream can forward them.
   * @returns {this}
   */
  retainWire() {
    this._retainWire = true;
    return this;
  }

  /** Completed lines since the last call, each already terminated by `\n`. */
  takeWire() {
    if (!this._wire.length) return "";
    const out = `${this._wire.join("\n")}\n`;
    this._wire = [];
    return out;
  }

  /**
   * @param {string|Uint8Array|Buffer} chunk
   * @returns {any[]}
   */
  push(chunk) {
    this._guard();
    const start = this.events.length;
    try {
      const bytes = toBytes(chunk);
      this._ingest(bytes, false);
      this._flushText();
      return this._batch(start);
    } catch (err) {
      this._batch(start);
      throw err;
    }
  }

  /**
   * Finish the stream. A trailing partial line is a complete line.
   * @returns {any[]}
   */
  finish() {
    this._guard();
    const start = this.events.length;
    try {
      return this._finishFrom(start);
    } catch (err) {
      this._batch(start);
      throw err;
    }
  }

  /** @param {number} start */
  _finishFrom(start) {
    this._ingest(new Uint8Array(), true);
    if (this.holdSlash) {
      if (this.recover === "off") {
        this._flushText();
        this._fail("syntax", "incomplete Content escape (trailing backslash)");
      }
      this.holdSlash = false;
    }
    if (this.state !== "line") this._endLine();
    else if (this.expectBody) {
      this._emit({
        type: "control",
        header: this.controlHeader,
        body: "",
      });
      this.expectBody = false;
      this.controlHeader = null;
      this.completed++;
    }
    this.pendingEmpty = false;
    this._flushText();
    this.finished = true;
    return this._batch(start);
  }

  /** @param {number} start */
  _batch(start) {
    const batch = this.events.slice(start);
    if (!this.retainEvents) this.events.length = start;
    return batch;
  }

  /** Live tree. Walk mode has none. */
  value() {
    if (this.mode !== "addressable") {
      throw new XaiopByteError("walk mode does not materialize a tree", {
        code: "no-tree",
      });
    }
    return this.live.value();
  }

  _guard() {
    if (this.failed) {
      throw new XaiopByteError("byte parser is closed after an error", {
        code: "closed",
        line: this.completed + 1,
      });
    }
    if (this.finished) {
      throw new XaiopByteError("byte parser is finished", {
        code: "closed",
        line: this.completed + 1,
      });
    }
  }

  /**
   * @param {Uint8Array} bytes
   * @param {boolean} final
   */
  _ingest(bytes, final) {
    let data = bytes;
    if (!this.bomDone) {
      data = this._consumeBom(data, final);
      if (!this.bomDone) return;
    }
    let text = "";
    try {
      text = this.decoder.decode(data, { stream: !final });
    } catch {
      const truncated = final && incompleteUtf8Tail(data);
      this._fail("utf8", truncated ? "truncated UTF-8" : "invalid UTF-8", "", null, false);
      return;
    }
    if (text) this._scan(text);
  }

  /**
   * @param {Uint8Array} bytes
   * @param {boolean} final
   */
  _consumeBom(bytes, final) {
    let all = bytes;
    if (this.bom.length) {
      const merged = new Uint8Array(this.bom.length + bytes.length);
      merged.set(this.bom, 0);
      merged.set(bytes, this.bom.length);
      all = merged;
    }
    if (!final && all.length < 3 && bomPrefix(all)) {
      this.bom = all;
      return new Uint8Array();
    }
    this.bom = new Uint8Array();
    this.bomDone = true;
    const start = all.length >= 3 && bomPrefix(all.subarray(0, 3)) ? 3 : 0;
    return start === 0 ? all : all.subarray(start);
  }

  /**
   * Bulk scan. Runs of ordinary text are slices; only newlines, escapes,
   * colons, and line-start bytes take the single-character transition.
   * @param {string} text
   */
  _scan(text) {
    const n = text.length;
    let i = 0;
    while (i < n) {
      if (this.skipLf) {
        this.skipLf = false;
        if (text.charCodeAt(i) === 10) {
          i++;
          continue;
        }
      }
      if (this._skipRest) {
        i = this._burnLine(text, i);
        continue;
      }
      if (this.holdSlash || this.state === "line") {
        i = this._one(text, i);
        continue;
      }
      if (this.state === "gap") {
        i = this._scanGap(text, i);
        continue;
      }
      i = this._scanRun(text, i, this.state === "value", this.state === "key");
    }
  }

  /**
   * @param {string} text
   * @param {number} i
   */
  _one(text, i) {
    const cp = text.codePointAt(i);
    this._char(String.fromCodePoint(cp));
    return i + (cp > 0xffff ? 2 : 1);
  }

  /**
   * @param {string} text
   * @param {number} i
   * @param {boolean} isValue
   * @param {boolean} stopColon
   */
  _scanRun(text, i, isValue, stopColon) {
    const n = text.length;
    const start = i;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 10 || c === 13 || (isValue && c === 92) || (stopColon && c === 58)) break;
      i += c >= 0xd800 && c <= 0xdbff && i + 1 < n ? 2 : 1;
    }
    if (i > start) {
      const slice = text.slice(start, i);
      if (isValue) this._appendValue(slice);
      else this._appendLine(slice);
    }
    return i < n ? this._one(text, i) : i;
  }

  /**
   * @param {string} text
   * @param {number} i
   */
  _scanGap(text, i) {
    const n = text.length;
    const start = i;
    while (i < n && text.charCodeAt(i) === 32) i++;
    if (i > start) this._appendLine(text.slice(start, i));
    if (i >= n) return i;
    if (text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13) return this._one(text, i);
    this.state = "value";
    return this._scanRun(text, i, true, false);
  }

  /** @param {string} s */
  _setLine(s) {
    this.lineParts = s ? [s] : [];
  }

  /** @param {string} s */
  _appendLine(s) {
    if (s) this.lineParts.push(s);
  }

  /** @param {string} s */
  _appendPending(s) {
    if (!s) return;
    this.pendingParts.push(s);
    this._lineLen += s.length;
    this._noteLimit("line");
  }

  /** @param {string} s */
  _appendValue(s) {
    this.lineParts.push(s);
    this.pendingParts.push(s);
    if (s) {
      this._lineLen += s.length;
      this._noteLimit("line");
    }
  }

  _lineString() {
    const parts = this.lineParts;
    if (parts.length <= 1) return parts[0] || "";
    const joined = parts.join("");
    this.lineParts = [joined];
    return joined;
  }

  _takePending() {
    const parts = this.pendingParts;
    this.pendingParts = [];
    if (parts.length === 0) return "";
    if (parts.length === 1) return parts[0];
    return parts.join("");
  }

  /**
   * @param {string} ch
   */
  _char(ch) {
    if (this.skipLf) {
      this.skipLf = false;
      if (ch === "\n") return;
    }
    const eol = ch === "\n" || ch === "\r";
    if (this.state === "line") {
      if (eol) {
        if (ch === "\r") this.skipLf = true;
        this.pendingEmpty = true;
        return;
      }
      if (this.pendingEmpty) {
        if (this.skipDepth > 0) {
          this.pendingEmpty = false;
        } else if (this.recover === "off") {
          this.pendingEmpty = false;
          this._fail("syntax", "empty line is a Content syntax error", "", null, false);
        } else {
          this.pendingEmpty = false;
          this._note("drop");
          this.completed++;
        }
      }
      if (this.mode === "walk" && ADDRESS_HEADS.has(ch) && this.recover === "off") {
        this._setLine(ch);
        this._fail("address-operator", `walk mode rejects ${ch}`, ch, null, false);
        return;
      }
      this._setLine(ch);
      if (ch === ":") {
        this._openContent();
        this.state = "gap";
        return;
      }
      const cp = ch.codePointAt(0);
      if (isDeferredOpHead(cp)) {
        // Same key/colon scan as 0.7 so `+2:x` and `'k:v` stay content events.
        this.state = "key";
        return;
      }
      this.state = isLineStartByte(cp) ? "struct" : "key";
      return;
    }
    if (eol) {
      if (ch === "\r") this.skipLf = true;
      this._endLine();
      return;
    }
    if (this.state === "struct") {
      this._appendLine(ch);
      return;
    }
    if (this.state === "key") {
      if (ch === ":") {
        this._appendLine(ch);
        this._openContent();
        this.state = "gap";
        return;
      }
      this._appendLine(ch);
      return;
    }
    if (this.state === "gap") {
      if (ch === " ") {
        this._appendLine(ch);
        return;
      }
      this.state = "value";
      this._valueChar(ch);
      return;
    }
    this._valueChar(ch);
  }

  _openContent() {
    if (this.skipDepth > 0) return;
    const line = this._lineString();
    const colon = line.lastIndexOf(":");
    const wireKey = line.slice(0, colon);
    const key = decodeWireLabel(wireKey, this.symbolKeys);
    const infos =
      this.mode === "addressable" ? this.live.cursorInfos() : this.walk.infos();
    if (key === "" && infos.some((info) => info.kind !== "array")) {
      if (this.recover === "structure") {
        this.poison = true;
        return;
      }
      if (this.recover !== "guess") {
        if (
          this._fail(
            "syntax",
            ":value scalar Content is only valid at array level",
            line,
            null,
            true,
          )
        ) {
          return;
        }
      }
    }
    this._textPieces = [];
    this._textTouched = false;
    const paths = infos.map((info) => {
      if (info.kind === "array") {
        const p = info.path.concat([info.length]);
        if (key !== "") p.push(key);
        return p;
      }
      return info.path.concat([key]);
    });
    const silent =
      this._watching() && (this._omitDepth > 0 || !paths.some((p) => this._keeps(p)));
    this.open = { key, paths, silent };
    this.pendingParts = [];
    this.holdSlash = false;
    if (!silent) this._emit({ type: "content-open", key, paths });
  }

  /**
   * @param {string} ch
   */
  _valueChar(ch) {
    if (this.holdSlash) {
      this.holdSlash = false;
      this._appendLine(ch);
      if (ch === "n") this._appendPending("\n");
      else if (ch === "r") this._appendPending("\r");
      else if (ch === "\\") this._appendPending("\\");
      else       if (this.recover === "off") {
        this._flushText();
        this._fail(
          "syntax",
          `unknown Content escape \\${ch}`,
          this._lineString(),
          this.open,
          true,
        );
        return;
      } else {
        this._appendPending(ch);
      }
      return;
    }
    if (ch === "\\") {
      this.holdSlash = true;
      this._appendLine(ch);
      return;
    }
    this._appendLine(ch);
    this._appendPending(ch);
  }

  _flushText() {
    if (!this.open || this.pendingParts.length === 0) return;
    if (this.open.silent) {
      this._takePending();
      return;
    }
    let text = this._takePending();
    if (this._deciders.length) {
      const verdict = this._callDecide({
        when: "text",
        key: this.open.key,
        paths: this.open.paths.map((p) => p.slice()),
        text,
      });
      if (verdict === null) {
        this._textTouched = true;
        this._textPieces.push(null);
        return;
      }
      if (typeof verdict === "string" && verdict !== text) {
        text = verdict;
        this._textTouched = true;
      }
      this._textPieces.push(text);
    }
    if (text) {
      this._emit({
        type: "content-text",
        key: this.open.key,
        paths: this.open.paths,
        text,
      });
    }
  }

  _endLine() {
    if (this.holdSlash) {
      if (this.recover === "off") {
        this._flushText();
        if (
          this._fail(
            "syntax",
            "incomplete Content escape (trailing backslash)",
            this._lineString(),
            this.open,
            false,
          )
        ) {
          return;
        }
      }
      this.holdSlash = false;
    }
    this._flushText();
    this._lineLen = 0;
    this._lineArmed = true;
    let line = this._lineString();
    this.lineParts = [];
    let open = this.open;
    this.open = null;
    this.pendingParts = [];
    this.state = "line";
    if (this._deciders.length && this.skipDepth === 0 && !this.poison) {
      const verdict = this._callDecide({
        when: "line",
        raw: line,
        view: classifyLine(line),
      });
      if (verdict === null) {
        this._cancel(open);
        this._clearText();
        this.completed++;
        return;
      }
      if (typeof verdict === "string") {
        line = verdict;
        this._clearText();
        if (!(open && isContentLine(line))) {
          this._cancel(open);
          open = null;
        }
      }
    }
    if (this.skipDepth > 0) {
      this._skipLine(line, open);
      return;
    }
    if (this.poison) {
      this.poison = false;
      this._cancel(open);
      this._note("drop");
      this.completed++;
      return;
    }
    try {
      this._drive(line, open);
    } catch (err) {
      this._clearText();
      if (isRecoverable(err) && this._deciders.length) {
        const code = err instanceof XaiopByteError ? err.code : "syntax";
        const message = stripLinePrefix(err.message || "");
        if (this._offerError(code, message, line, open, false)) return;
      }
      if (this.recover !== "off" && isRecoverable(err)) {
        this._onLineError(line, open, err);
        return;
      }
      if (err instanceof XaiopByteError) {
        if (!this.failed) {
          this.failed = true;
          this._emit({ type: "error", code: err.code, line: err.line });
        }
        throw err;
      }
      if (err instanceof XaiopSyntaxError) {
        if (this._fail("syntax", stripLinePrefix(err.message), line, open, false)) return;
      }
      throw err;
    }
  }

  /**
   * @param {string} line
   * @param {{ key: string, paths: any[] }|null} open
   */
  _drive(line, open) {
    const lineNo = this.completed + 1;
    if (this.expectBody) {
      if (this._retainWire) this._wire.push(line);
      this._emit({
        type: "control",
        header: this.controlHeader,
        body: line,
      });
      this.expectBody = false;
      this.controlHeader = null;
      this.completed++;
      return;
    }
    if (line.length === 0) {
      if (this.recover === "off") {
        if (this._fail("syntax", "empty line is a Content syntax error", "", open, false)) return;
      }
      this._note("drop");
      this.completed++;
      return;
    }
    if (this.demuxControl && isSdkControlLine(line)) {
      if (this._retainWire) this._wire.push(line);
      this.expectBody = true;
      this.controlHeader = line;
      this.completed++;
      return;
    }
    if (open || isContentLine(line)) {
      const colon = line.indexOf(":");
      const rawValue = colon < 0 ? "" : line.slice(colon + 1);
      const key = open
        ? open.key
        : decodeWireLabel(line.slice(0, colon), this.symbolKeys);
      let value = parseValue(rawValue, lineNo);
      let feed = line;
      if (this._textTouched) {
        const decoded = this._textPieces.filter((part) => part != null).join("");
        const escaped = escapeContent(decoded);
        value = parseValue(escaped, lineNo);
        const head = colon < 0 ? (key === "" ? ":" : `${key}:`) : line.slice(0, colon + 1);
        feed = head + escaped;
      }
      this._clearText();
      const paths = open ? open.paths : this._pathsFor(key);
      if (this._watching() && !this._contentWatched(paths, line)) {
        this.walk.applyContent(key, lineNo);
        this.completed++;
        return;
      }
      if (this.mode === "addressable") {
        if (this._watching()) this.walk.applyContent(key, lineNo);
        this.live.feedLine(feed);
        this._accountTree(paths && paths[0], contentChars(value, rawValue) + (key ? key.length : 0));
      } else this.walk.applyContent(key, lineNo);
      if (!open) {
        this._emit({ type: "content-open", key, paths });
        const text = displayText(rawValue);
        if (text) this._emit({ type: "content-text", key, paths, text });
      }
      this._emit({
        type: "content-commit",
        key,
        paths,
        value,
      });
      this._remember(feed);
      this.completed++;
      return;
    }
    this._clearText();
    if (this._watching() && !this._structureWatched(line, lineNo)) {
      this.completed++;
      return;
    }
    if (this.mode === "addressable") {
      if (this._watching()) this.walk.applyStructure(line, lineNo);
      this.live.feedLine(line);
      if (line !== ".") this._accountTree(null, line.length);
    } else this.walk.applyStructure(line, lineNo);
    this._emitStructure(line);
    this._remember(line);
    this.completed++;
  }

  /** @param {string} line */
  _emitStructure(line) {
    const view = classifyLine(line);
    const cursors =
      this.mode === "addressable"
        ? this.live.cursorInfos().map((info) => info.path)
        : [this.walk.path()];
    this._emit({
      type: "structure",
      kind: view.kind,
      raw: line,
      name: view.name,
      arg: view.path,
      annotation: view.annotationText,
      cursors,
    });
  }

  /** @param {string} key */
  _pathsFor(key) {
    const infos =
      this.mode === "addressable" ? this.live.cursorInfos() : this.walk.infos();
    return infos.map((info) => {
      if (info.kind === "array") {
        const path = info.path.concat([info.length]);
        if (key !== "") path.push(key);
        return path;
      }
      return info.path.concat([key]);
    });
  }

  _cursorSample() {
    const infos =
      this.mode === "addressable" ? this.live.cursorInfos() : this.walk.infos();
    const info = infos[0] || { kind: "none", length: -1 };
    return { kind: info.kind, length: info.length, broadcast: infos.length > 1 };
  }

  /**
   * @param {string} line
   * @param {{ key: string, paths: any[] }|null} open
   */
  _skipLine(line, open) {
    this._cancel(open);
    const shape = lineShape(line);
    if (shape === "phase") {
      this.skipDepth = 0;
      this._drive(line, null);
      return;
    }
    if (shape === "enter") this.skipDepth++;
    else if (shape === "exit") this.skipDepth--;
    if (this.skipDepth < 0) this.skipDepth = 0;
    this.completed++;
  }

  /**
   * @param {string} line
   * @param {{ key: string, paths: any[] }|null} open
   * @param {Error} err
   */
  _onLineError(line, open, err) {
    const message = stripLinePrefix(err.message || "");
    const code = err instanceof XaiopByteError ? err.code : "syntax";
    this._cancel(open);
    if (this.recover === "structure") {
      const shape = lineShape(line);
      if ((shape === "enter" || shape === "popEnter") && !this._cursorSample().broadcast) {
        this._note("skip");
        this.skipDepth = 1;
        this.completed++;
        return;
      }
      this._note("drop");
      this.completed++;
      return;
    }
    this._note("rewrite");
    this.completed++;
    const sample = this._cursorSample();
    const lines = guessLines(line, message, sample.kind, sample.length, code);
    this._rewriteAll(lines, 0);
  }

  /**
   * @param {string[]} lines
   * @param {number} depth
   */
  _rewriteAll(lines, depth) {
    for (const line of lines) {
      try {
        this._drive(line, null);
      } catch (err) {
        if (!(err instanceof XaiopSyntaxError) && !(err instanceof XaiopByteError)) throw err;
        if (depth >= 4) {
          this._note("drop");
          this.completed++;
          continue;
        }
        const sample = this._cursorSample();
        const code = err instanceof XaiopByteError ? err.code : "syntax";
        const next = guessLines(
          line,
          stripLinePrefix(err.message || ""),
          sample.kind,
          sample.length,
          code,
        );
        if (next.length === 1 && next[0] === line) {
          this._note("drop");
          this.completed++;
          continue;
        }
        this._note("rewrite");
        this.completed++;
        this._rewriteAll(next, depth + 1);
      }
    }
  }

  /** @param {string} action */
  _note(action) {
    this._emit({
      type: "recover",
      mode: this.recover,
      action,
      line: this.completed + 1,
    });
  }

  /** @param {{ key: string, paths: any[] }|null} open */
  _cancel(open) {
    if (!open) return;
    this._emit({ type: "content-cancel", key: open.key, paths: open.paths });
  }

  /**
   * @param {string} code
   * @param {string} message
   */
  /**
   * @param {string} code
   * @param {string} message
   * @param {string} [raw]
   * @param {{ key: string, paths: any[] }|null} [open]
   * @param {boolean} [midLine]
   * @returns {boolean} true when a decide hook handled the failure
   */
  _fail(code, message, raw, open, midLine) {
    if (this._offerError(code, message, raw, open, midLine === true)) return true;
    const line = this.completed + 1;
    this.failed = true;
    this._emit({ type: "error", code, line });
    throw new XaiopByteError(message, { code, line });
  }

  _offerError(code, message, raw, open, midLine) {
    if (!this._deciders.length || this._inDecide) return false;
    this._inDecide = true;
    try {
      const verdict = this._callDecide({
        when: "error",
        code,
        message,
        line: this.completed + 1,
        raw: raw == null ? "" : raw,
      });
      if (verdict === null) {
        this._cancel(open || this.open);
        this._resetAfterDecide();
        this.completed++;
        this._skipRest = midLine;
        return true;
      }
      if (typeof verdict === "string") {
        this._cancel(open || this.open);
        this._resetAfterDecide();
        this._skipRest = midLine;
        try {
          this._drive(verdict, null);
        } catch (err) {
          const msg = stripLinePrefix(
            err && err.message ? err.message : "decide replacement failed",
          );
          const lineNo = this.completed + 1;
          this.failed = true;
          this._emit({ type: "error", code: "syntax", line: lineNo });
          throw new XaiopByteError(msg, { code: "syntax", line: lineNo });
        }
        return true;
      }
      if (verdict === DECIDE_STRUCTURE || verdict === DECIDE_GUESS) {
        const prev = this.recover;
        this.recover = verdict.preset;
        const err = new XaiopByteError(message, { code, line: this.completed + 1 });
        this._onLineError(raw == null ? "" : raw, open || this.open, err);
        this.recover = prev;
        this._resetAfterDecide();
        this._skipRest = midLine;
        return true;
      }
      return false;
    } finally {
      this._inDecide = false;
    }
  }

  _resetAfterDecide() {
    this.lineParts = [];
    this.pendingParts = [];
    this._lineLen = 0;
    this._lineArmed = true;
    this.holdSlash = false;
    this.open = null;
    this.poison = false;
    this.state = "line";
    this._clearText();
  }

  _clearText() {
    this._textPieces = [];
    this._textTouched = false;
  }

  /** @param {string} line */
  _remember(line) {
    if (this._retainWire) this._wire.push(line);
  }

  _watching() {
    return !!(this._watches && !this._forceAll);
  }

  _prefix(path, sub) {
    if (path.length > sub.length) return false;
    for (let i = 0; i < path.length; i++) if (path[i] !== sub[i]) return false;
    return true;
  }

  _keeps(path) {
    for (const sub of this._watches) {
      if (this._prefix(path, sub) || this._prefix(sub, path)) return true;
    }
    return false;
  }

  _exact(path) {
    for (const sub of this._watches) {
      if (sub.length === path.length && this._prefix(path, sub)) return true;
    }
    return false;
  }

  /**
   * @param {any[]} paths
   * @param {string} line
   */
  _contentWatched(paths, line) {
    if (this._omitDepth > 0) {
      this._bumpOmit(line);
      return false;
    }
    return paths.some((path) => this._keeps(path));
  }

  /**
   * @param {string} line
   * @param {number} lineNo
   */
  _structureWatched(line, lineNo) {
    if (this._omitDepth > 0) {
      this._bumpOmit(line);
      this.walk.applyStructure(line, lineNo);
      return false;
    }
    const shape = lineShape(line);
    if (shape === "phase" || shape === "exit" || shape === "popEnter") return true;
    const next = this._predictEnter(line);
    if (next && !this._keeps(next)) {
      this._omitDepth = 1;
      this.walk.applyStructure(line, lineNo);
      return false;
    }
    return true;
  }

  /** @param {string} line */
  _bumpOmit(line) {
    const shape = lineShape(line);
    if (shape === "phase") {
      this._omitDepth = 0;
      return;
    }
    if (shape === "enter") this._omitDepth++;
    else if (shape === "exit" || shape === "popEnter") this._omitDepth--;
    if (this._omitDepth < 0) this._omitDepth = 0;
  }

  /** @param {string} line */
  _predictEnter(line) {
    const info = (this.walk.infos()[0]) || { path: [], kind: "none", length: -1 };
    const path = info.path.slice();
    if (line === ">" || line === "-") {
      if (info.kind === "array") path.push(info.length);
      return path;
    }
    if (line.startsWith(">")) {
      let name = line.slice(1);
      if (name.endsWith("-")) name = name.slice(0, -1);
      const chain = name.split(">");
      for (const part of chain) if (part) path.push(part);
      return path;
    }
    return path;
  }

  /**
   * @param {string} text
   * @param {number} i
   */
  _burnLine(text, i) {
    const n = text.length;
    while (i < n) {
      const c = text.charCodeAt(i);
      i += c >= 0xd800 && c <= 0xdbff && i + 1 < n ? 2 : 1;
      if (c === 10 || c === 13) {
        if (c === 13) this.skipLf = true;
        this._skipRest = false;
        this.state = "line";
        break;
      }
    }
    return i;
  }

  _callDecide(detail) {
    let value = detail.when === "text" ? detail.text : detail.raw;
    let changed = false;
    for (let i = 0; i < this._deciders.length; i++) {
      const ctx =
        detail.when === "text"
          ? { when: "text", key: detail.key, paths: detail.paths, text: value }
          : detail.when === "line"
            ? { when: "line", raw: value, view: classifyLine(value) }
            : {
                when: "error",
                code: detail.code,
                message: detail.message,
                line: detail.line,
                raw: value,
              };
      const verdict = this._deciders[i](ctx);
      if (verdict === null) return null;
      if (verdict === DECIDE_STRUCTURE || verdict === DECIDE_GUESS) {
        if (detail.when !== "error") {
          throw new TypeError("decideStructure and decideGuess are only valid for an error");
        }
        return verdict;
      }
      if (typeof verdict === "string") {
        value = verdict;
        changed = true;
        continue;
      }
      if (verdict !== undefined) {
        throw new TypeError("decide hook must return a string, null, or undefined");
      }
    }
    return changed ? value : undefined;
  }

  /**
   * @param {any} ev
   */
  _emit(ev) {
    if (ev.paths) ev.paths = ev.paths.map((p) => p.slice());
    if (ev.cursors) ev.cursors = ev.cursors.map((p) => p.slice());
    this.events.push(ev);
  }
}

/**
 * @param {string|Uint8Array|Buffer} chunk
 */
/**
 * @param {Uint8Array} bytes
 */
/**
 * @param {Uint8Array} bytes
 */
/**
 * @param {Error} err
 */
function isRecoverable(err) {
  return err instanceof XaiopSyntaxError || err instanceof XaiopByteError;
}

/**
 * @param {string} line
 */
function lineShape(line) {
  if (line === ".") return "phase";
  if (line === "<") return "exit";
  if (line.startsWith("<")) return "popEnter";
  if (line === "-" || line.startsWith(">")) return "enter";
  return "other";
}

/**
 * @param {string} line
 */
function isContentLine(line) {
  if (!line) return false;
  const head = line.charCodeAt(0);
  if (isDeferredOpHead(head)) return line.indexOf(":") !== -1;
  if (isOperatorHead(head)) return false;
  return line.indexOf(":") !== -1;
}

/**
 * @param {string} name
 */
function sanitizeName(name) {
  const cleaned = String(name)
    .replace(/[\s:>@&]/g, "")
    .replace(/^[=.!?#+-]+/g, "");
  return cleaned || "_";
}

/**
 * @param {string} rawValue
 */
function displayText(rawValue) {
  let i = 0;
  if (rawValue.startsWith(" ")) {
    while (rawValue[i] === " ") i++;
  }
  return unescapeLoose(rawValue.slice(i));
}

/**
 * @param {string} value
 */
function escapeContent(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") out += "\\\\";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else out += c;
  }
  return out;
}

function unescapeLoose(value) {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== "\\") {
      out += value[i];
      continue;
    }
    const n = value[i + 1];
    if (n === "n") out += "\n";
    else if (n === "r") out += "\r";
    else if (n === "\\") out += "\\";
    else if (n == null) break;
    else out += n;
    i++;
  }
  return out;
}

/**
 * @param {string} line
 */
function relaxEscapes(line) {
  const colon = line.indexOf(":");
  if (colon < 0) return bareAsContent(line, "object");
  const key = line.slice(0, colon);
  const raw = line.slice(colon + 1).replace(/\\$/g, "");
  return `${key}: ${unescapeLoose(raw)}`;
}

/**
 * @param {string} line
 * @param {string} kind
 */
function bareAsContent(line, kind) {
  if (kind === "array") return `: ${line}`;
  return `${sanitizeName(line)}: ${line}`;
}

/**
 * @param {string} line
 */
function sanitizeOperator(line) {
  const collapsed = line.replace(/>{2,}/g, ">");
  if (collapsed.startsWith("<")) return `<${sanitizeName(collapsed.slice(1))}`;
  const array = collapsed.startsWith(">") && collapsed.endsWith("-") && collapsed.length > 2;
  let body = collapsed.startsWith(">") || collapsed.startsWith("<") ? collapsed.slice(1) : collapsed;
  if (array) body = body.slice(0, -1);
  body = body.replace(/>{2,}/g, ">");
  const parts = body.split(">").map(sanitizeName).filter(Boolean);
  if (!parts.length) return array ? ">_-" : ">_";
  if (array && parts.length === 1) return `>${parts[0]}-`;
  return `>${parts.join(">")}`;
}

/**
 * @param {string} line
 */
function enterChain(line) {
  let rest = line.slice(1);
  const colon = rest.indexOf(":");
  if (colon >= 0) rest = rest.slice(0, colon);
  const parts = rest.split(">").map(sanitizeName).filter(Boolean);
  if (!parts.length) return [">_"];
  return parts.map((part) => `>${part}`);
}

/**
 * @param {string} line
 * @param {number} length
 */
function questionLines(line, length) {
  const rest = line.slice(1);
  if (/^\d+$/.test(rest)) {
    const idx = Number(rest);
    const have = length < 0 ? 0 : length;
    const extra = Math.max(1, idx - have + 1);
    /** @type {string[]} */
    const out = [];
    for (let i = 0; i < extra; i++) {
      if (i) out.push("<");
      out.push(">");
    }
    return out;
  }
  const colon = rest.indexOf(":");
  if (colon > 0) return [">", rest];
  return [">"];
}

/**
 * @param {string} line
 * @param {string} message
 * @param {string} kind
 * @param {number} length
 * @returns {string[]}
 */
function guessLines(line, message, kind, length, code) {
  const msg = message || "";
  if (code === "address-operator") return enterChain(line);
  if (msg.includes("empty line")) return [];
  if (msg.includes("unknown Content escape") || msg.includes("incomplete Content escape")) {
    return [relaxEscapes(line)];
  }
  if (msg.includes("Bare Label") || msg.includes("unknown line form")) {
    return [bareAsContent(line, kind)];
  }
  if (msg.includes("invalid label name") || msg.includes("same-symbol stacking")) {
    return [sanitizeOperator(line)];
  }
  if (msg.includes("< at Root")) return [];
  if (msg.includes("bare > after fragment")) return [];
  if (msg.includes("bare - cannot open root array")) return [">_-"];
  if (msg.includes("while Cursor is inside an array")) return ["<", line];
  if (msg.includes("not valid on a scalar") || msg.includes("Content is not valid on a scalar")) {
    return ["<", ">", line];
  }
  if (msg.includes("only valid at array level")) {
    const raw = line.slice(line.indexOf(":") + 1);
    return [">_-", `:${raw}`];
  }
  if (msg.includes("requires an array")) return [">_-", ...questionLines(line, 0)];
  if (msg.includes("matched no array") || msg.includes("out of range")) {
    return questionLines(line, length);
  }
  if (
    msg.includes("not found") ||
    msg.includes("no match") ||
    msg.includes("before any tree") ||
    msg.includes("empty = path") ||
    msg.includes("invalid") && msg.includes("path") ||
    msg.includes("address-operator")
  ) {
    if (msg.includes("empty = path") || msg.includes("empty ? selector")) return [];
    if (line.startsWith("?") || line.startsWith("&")) {
      return line.startsWith("&") ? [] : questionLines(line, length);
    }
    return enterChain(line);
  }
  if (msg.includes("bare &") || msg.includes("&path") || msg.includes("cannot delete") || msg.includes("deletes the current")) {
    return [];
  }
  if (msg.includes("broadcast mode is active")) return [".", line];
  if (line.startsWith(">")) return [sanitizeOperator(line)];
  if (line === "-") return [">_-"];
  if (line.startsWith("<")) return [];
  if (line === ".") return ["."];
  return [bareAsContent(line, kind)];
}

function bomPrefix(bytes) {
  const bom = [0xef, 0xbb, 0xbf];
  for (let i = 0; i < bytes.length && i < 3; i++) {
    if (bytes[i] !== bom[i]) return false;
  }
  return true;
}

/**
 * @param {Uint8Array} bytes
 */
function incompleteUtf8Tail(bytes) {
  const n = bytes.length;
  if (n === 0) return false;
  let i = n - 1;
  let cont = 0;
  while (i >= 0 && cont < 3 && (bytes[i] & 0xc0) === 0x80) {
    cont++;
    i--;
  }
  if (i < 0) return false;
  const lead = bytes[i];
  let need = 0;
  if ((lead & 0xe0) === 0xc0) need = 2;
  else if ((lead & 0xf0) === 0xe0) need = 3;
  else if ((lead & 0xf8) === 0xf0) need = 4;
  else return false;
  return n - i < need;
}

function toBytes(chunk) {
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  if (chunk instanceof Uint8Array) return chunk;
  throw new TypeError("XaiopByteParser.push requires a string or bytes");
}

function pathEq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class XaiopSink {
  /**
   * @param {{
   *   mode?: "walk"|"addressable",
   *   symbolKeys?: boolean,
   *   demuxControl?: boolean,
   * }} [options]
   */
  constructor(options = {}) {
    this.parser = new XaiopByteParser(options);
    /** @type {{ path: (string|number)[], mode: string, onText?: Function, onCommit?: Function, onCancel?: Function, onRecover?: Function }[]} */
    this.subs = [];
    /** @type {Function[]} */
    this.eventListeners = [];
  }

  /**
   * @param {(string|number)[]} path
   * @param {"append"|"replace"|"clone"} mode
   * @param {{
   *   onText?: (text: string, ctx: any) => void,
   *   onCommit?: (value: unknown, ctx: any) => void,
   *   onCancel?: (ctx: any) => void,
   *   onRecover?: (ctx: any) => void,
   * }} handlers
   */
  on(path, mode, handlers = {}) {
    if (!Array.isArray(path)) {
      throw new TypeError("XaiopSink.on path must be a segment array");
    }
    if (mode !== "append" && mode !== "replace" && mode !== "clone") {
      throw new TypeError("XaiopSink.on mode must be append, replace, or clone");
    }
    this.parser.watch(path);
    this.subs.push({
      path: path.slice(),
      mode,
      onText: handlers.onText,
      onCommit: handlers.onCommit,
      onCancel: handlers.onCancel,
      onRecover: handlers.onRecover,
    });
    return this;
  }

  /**
   * Forward each parser event unchanged.
   * @param {(ev: any) => void} fn
   */
  onEvent(fn) {
    if (typeof fn !== "function") throw new TypeError("XaiopSink.onEvent requires a function");
    this.parser.watchAll();
    this.eventListeners.push(fn);
    return this;
  }

  lineLimit(limit) {
    this.parser.lineLimit(limit);
    return this;
  }

  treeLimit(limit) {
    this.parser.treeLimit(limit);
    return this;
  }

  onLimit(fn) {
    this.parser.onLimit(fn);
    return this;
  }

  clearLimit() {
    this.parser.clearLimit();
    return this;
  }

  /** @param {Function} fn */
  onDecide(fn) {
    this.parser.onDecide(fn);
    return this;
  }

  /** @returns {this} */
  clearDecide() {
    this.parser.clearDecide();
    return this;
  }

  /**
   * @param {string|Uint8Array|Buffer} chunk
   */
  push(chunk) {
    return this._dispatch(this.parser.push(chunk));
  }

  finish() {
    return this._dispatch(this.parser.finish());
  }

  value() {
    return this.parser.value();
  }

  /**
   * @param {any[]} events
   */
  _dispatch(events) {
    /** @type {Set<object>} */
    const retracted = new Set();
    for (const ev of events) {
      for (const fn of this.eventListeners) fn(ev);
      if (ev.type === "content-cancel") {
        for (const sub of this.subs) {
          if (!(ev.paths || []).some((p) => pathEq(p, sub.path))) continue;
          retracted.add(sub);
          if (sub.onCancel) sub.onCancel(ev);
        }
        continue;
      }
      if (ev.type === "recover") {
        for (const sub of retracted) {
          if (sub.onRecover) sub.onRecover(ev);
        }
        retracted.clear();
        continue;
      }
      if (ev.type !== "content-text" && ev.type !== "content-commit") continue;
      for (const sub of this.subs) {
        const hit = (ev.paths || []).some((p) => pathEq(p, sub.path));
        if (!hit) continue;
        if (ev.type === "content-text" && sub.mode === SINK_MODE.APPEND && sub.onText) {
          sub.onText(ev.text, ev);
        }
        if (ev.type === "content-commit" && sub.onCommit && sub.mode !== SINK_MODE.APPEND) {
          const value =
            sub.mode === SINK_MODE.CLONE ? structuredClone(ev.value) : ev.value;
          sub.onCommit(value, ev);
        }
      }
    }
    return events;
  }
}

/**
 * Byte parser used by a stream or socket. Forwards only lines the decide
 * hook kept, so the checkpoint does not see a dropped or rewritten line.
 */
export class DecideGate {
  /**
   * @param {boolean} symbolKeys
   * @param {Function[]} deciders
   */
  constructor(symbolKeys, deciders) {
    this.parser = new XaiopByteParser({
      mode: "walk",
      symbolKeys: symbolKeys === true,
      demuxControl: true,
    });
    this.parser.retainWire();
    for (const fn of deciders) this.parser.onDecide(fn);
  }

  /** @param {Function} fn */
  onDecide(fn) {
    this.parser.onDecide(fn);
    return this;
  }

  /** @param {string} chunk */
  push(chunk) {
    this.parser.push(chunk);
    return this.parser.takeWire();
  }

  finish() {
    if (!this.parser.finished && !this.parser.failed) this.parser.finish();
    return this.parser.takeWire();
  }
}

export { LINE_KIND };
