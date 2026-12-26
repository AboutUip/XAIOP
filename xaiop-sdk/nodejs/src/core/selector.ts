import { cloneJson } from "./clone.js";
import { LiveXaiopParser, XaiopFragment, XaiopSyntaxError } from "./parse.js";
import { SelectorData, type SelectorPlan, type SelectorSegment } from "./selector-data.js";
import { XaiopSelectorError } from "./selector-error.js";
import { canonicalizeType, valueMatchesType, type CanonicalType } from "./types.js";

export type XaiopSelectorPath = readonly SelectorSegment[];
export type XaiopSelectorType = string | CanonicalType;

export interface XaiopSelectorOptions {
  operators?: "all" | "data";
  symbolKeys?: boolean;
}

export interface XaiopSelectionContext {
  readonly path: XaiopSelectorPath;
  readonly phase: number;
  readonly line: number;
  readonly boundary: "dot" | "eof";
}

export interface XaiopSubscriptionOptions<T = unknown> {
  type?: XaiopSelectorType | readonly XaiopSelectorType[];
  take?: "all" | "first";
  constant?: "verify";
  map?: (value: unknown, context: XaiopSelectionContext) => T;
  onValue: (value: T, context: XaiopSelectionContext) => void;
  onMissing?: (context: XaiopSelectionContext) => void;
  onError?: (error: XaiopSelectorError) => void;
}

interface Subscription {
  path: XaiopSelectorPath;
  plan: SelectorPlan[];
  options: XaiopSubscriptionOptions;
  accepts?: (value: unknown) => boolean;
  present: boolean;
  baseline?: unknown;
  done: boolean;
}

type LineState = "start" | "head" | "raw" | "value" | "skip" | "annotation";
const UTF8_WINDOW = 16 * 1024;

function createPlan(): SelectorPlan {
  return { direct: 0, active: 0, children: new Map() };
}

function typeMatcher(type: XaiopSubscriptionOptions["type"]): Subscription["accepts"] {
  if (type === undefined) return undefined;
  const types = Array.isArray(type) ? type : [type];
  if (!types.length) throw new TypeError("subscription type union must not be empty");
  const matchers = types.map((entry) => {
    if (entry === "number") return (value: unknown) => typeof value === "number" && Number.isFinite(value);
    const expected = canonicalizeType(entry === "boolean" ? "bool" : entry);
    return (value: unknown) => valueMatchesType(value, expected);
  });
  if (matchers.length === 1) return matchers[0];
  return (value) => matchers.some((match) => match(value));
}

function lookup(root: unknown, path: XaiopSelectorPath): unknown {
  let value = root;
  for (const part of path) {
    if (value === null || typeof value !== "object" ||
        Array.isArray(value) !== (typeof part === "number") || !Object.hasOwn(value, part)) {
      return undefined;
    }
    value = value[part];
  }
  return value;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object" ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

function requireSync(result: unknown): void {
  if (result != null && typeof (result as PromiseLike<unknown>).then === "function") {
    // Reject asynchronous callbacks without leaving a rejected promise unhandled.
    void Promise.resolve(result).catch(() => {});
    throw new TypeError("selector callbacks must be synchronous");
  }
}

/** Phase subscriptions on a strict XAIOP 0.8 document stream. */
export class XaiopSelector {
  #plan = createPlan();
  #subscriptions: Subscription[] = [];
  #data?: SelectorData;
  #live?: LiveXaiopParser;
  #decoder?: TextDecoder;
  #input?: "string" | "bytes";
  #busy = false;
  #closed = false;
  #line = 0;
  #phase = 0;
  #dirty = false;
  #started = false;
  #emptyLine = false;
  #skipLf = false;
  #holdSlash = false;
  #nextSlash = -1;
  #state: LineState = "start";
  #parts: string[] = [];

  constructor(options: XaiopSelectorOptions = {}) {
    const { operators = "all", symbolKeys = false } = options;
    if (operators === "all") this.#live = new LiveXaiopParser({ symbolKeys });
    else if (operators === "data") this.#data = new SelectorData(this.#plan, symbolKeys);
    else throw new TypeError('operators must be "all" or "data"');
  }

  subscribe<T = unknown>(path: XaiopSelectorPath, options: XaiopSubscriptionOptions<T>): this {
    this.#guard();
    if (this.#input) throw new TypeError("register subscriptions before feeding the stream");
    if (!Array.isArray(path)) throw new TypeError("subscription path must be an array of keys and indexes");
    const selectionPath: XaiopSelectorPath = Object.freeze(Array.from(path));
    for (const part of selectionPath) {
      if (typeof part !== "string" && (!Number.isSafeInteger(part) || part < 0)) {
        throw new TypeError("subscription indexes must be non-negative safe integers");
      }
    }
    const { type, take = "all", constant, map, onValue, onMissing, onError } = options;
    if (take !== "all" && take !== "first") throw new TypeError('take must be "all" or "first"');
    if (constant !== undefined && constant !== "verify") throw new TypeError('constant must be "verify"');
    if (constant && take === "first") throw new TypeError('constant cannot verify a subscription with take: "first"');
    if (typeof onValue !== "function") throw new TypeError("subscription requires onValue");
    for (const callback of [map, onMissing, onError]) {
      if (callback !== undefined && typeof callback !== "function") throw new TypeError("expected a subscription callback");
    }
    const accepts = typeMatcher(type);
    const plan = [this.#plan];
    let node = this.#plan;
    for (const part of selectionPath) {
      let child = node.children.get(part);
      if (!child) {
        child = createPlan();
        node.children.set(part, child);
        node.singleKey = node.children.size === 1 && typeof part === "string" ? part : undefined;
      }
      plan.push(child);
      node = child;
    }
    node.direct++;
    for (const step of plan) step.active++;
    this.#subscriptions.push({
      path: selectionPath, plan, accepts, options: { take, constant, map, onValue, onMissing, onError },
      present: false, done: false,
    });
    return this;
  }

  push(chunk: string | Uint8Array): this {
    this.#guard();
    const format = typeof chunk === "string" ? "string" : chunk instanceof Uint8Array ? "bytes" : undefined;
    if (!format) throw new TypeError("selector.push requires a string or Uint8Array");
    if (chunk.length === 0) return this;
    if (this.#input && this.#input !== format) throw new TypeError("use either strings or UTF-8 bytes for a selector stream");
    this.#input = format;
    this.#busy = true;
    try {
      if (typeof chunk === "string") {
        this.#scan(chunk);
      } else {
        this.#decoder ??= new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        for (let start = 0; start < chunk.length; start += UTF8_WINDOW) {
          this.#scan(this.#decode(chunk.subarray(start, start + UTF8_WINDOW)));
        }
      }
    } catch (error) {
      this.#close();
      throw error;
    } finally {
      this.#busy = false;
    }
    return this;
  }

  finish(): this {
    this.#guard();
    this.#busy = true;
    try {
      if (this.#decoder) this.#scan(this.#decode());
      if (this.#started) this.#endLine();
      if (this.#dirty) this.#publish("eof");
    } finally {
      this.#close();
      this.#busy = false;
    }
    return this;
  }

  #close(): void {
    this.#closed = true;
    this.#data = undefined;
    this.#live = undefined;
    this.#decoder = undefined;
    this.#parts.length = 0;
    this.#subscriptions.length = 0;
    this.#plan.children.clear();
  }

  #guard(): void {
    if (this.#busy) throw new XaiopSelectorError("busy", "reentrant selector call", { line: this.#line });
    if (this.#closed) throw new XaiopSelectorError("closed", "selector is closed", { line: this.#line });
  }

  #decode(bytes?: Uint8Array): string {
    try {
      return this.#decoder.decode(bytes, { stream: bytes !== undefined });
    } catch (cause) {
      throw new XaiopSelectorError("utf8", "invalid or incomplete UTF-8", { line: this.#line + 1, cause });
    }
  }

  #scan(text: string): void {
    if (!text.length) return;
    const data = this.#data;
    let start = this.#skipLf && text.charCodeAt(0) === 10 ? 1 : 0;
    this.#skipLf = false;
    this.#nextSlash = -1;
    let lf = text.indexOf("\n", start);
    let cr = text.indexOf("\r", start);
    while (lf !== -1 || cr !== -1) {
      const isCr = cr !== -1 && (lf === -1 || cr < lf);
      const end = isCr ? cr : lf;
      const head = data && end === start + 1 ? text.charCodeAt(start) : 0;
      if ((head === 62 || head === 60 || head === 45 || head === 46) && !this.#started && !this.#emptyLine) {
        // A complete one-character cursor line never needs the partial-line buffer.
        const line = ++this.#line;
        if (head === 46) {
          this.#closePhase();
        } else {
          if (head === 60) data.pop(line);
          else data.anonymous(head === 62 ? "object" : "array", line);
          this.#dirty = true;
        }
      } else {
        if (end > start) this.#piece(text, start, end);
        this.#endLine();
      }
      start = end + 1;
      if (isCr) {
        if (lf === start) {
          start++;
          lf = text.indexOf("\n", start);
        } else if (start === text.length) {
          this.#skipLf = true;
        }
        cr = text.indexOf("\r", start);
      } else {
        lf = text.indexOf("\n", start);
      }
    }
    if (start < text.length) this.#piece(text, start, text.length);
  }

  #piece(text: string, start: number, end: number): void {
    if (this.#emptyLine) throw new XaiopSyntaxError("empty line is a Content syntax error", { line: this.#line + 1 });
    if (!this.#started) {
      this.#started = true;
      if (this.#line === 0 && text.charCodeAt(start) === 0xfeff) start++;
    }
    if (start === end) return;
    if (this.#state === "start") {
      if (!this.#data) this.#state = "raw";
      else {
        const head = text[start];
        if (head === "#") this.#state = "annotation";
        else this.#state = "<>@=!?&".includes(head) ? "raw" : "head";
      }
    }
    if (this.#state === "head") {
      let colon = start;
      while (colon < end && text.charCodeAt(colon) !== 58) colon++;
      if (colon < end) {
        let keep: boolean;
        if (this.#parts.length) {
          const key = this.#takeParts() + text.slice(start, colon);
          keep = this.#data.beginContent(key, 0, key.length, this.#line + 1);
        } else {
          keep = this.#data.beginContent(text, start, colon, this.#line + 1);
        }
        start = colon + 1;
        this.#state = keep ? "value" : "skip";
      }
    }
    if (start === end || this.#state === "annotation") return;
    if (this.#state === "skip") this.#checkEscapes(text, start, end);
    else this.#parts.push(text.slice(start, end));
  }

  #checkEscapes(text: string, start: number, end: number): void {
    let slash = this.#nextSlash;
    if (this.#holdSlash) {
      this.#checkEscape(text[start++]);
      this.#holdSlash = false;
    }
    while (start < end) {
      if (slash < start) {
        slash = text.indexOf("\\", start);
        if (slash === -1) slash = Infinity;
      }
      if (slash >= end) break;
      if (slash + 1 === end) {
        this.#holdSlash = true;
        break;
      }
      this.#checkEscape(text[slash + 1]);
      start = slash + 2;
    }
    this.#nextSlash = slash;
  }

  #checkEscape(next: string): void {
    if (next !== "n" && next !== "r" && next !== "\\") {
      throw new XaiopSyntaxError(`unknown Content escape \\${next}`, { line: this.#line + 1 });
    }
  }

  #takeParts(): string {
    const text = this.#parts.length > 1 ? this.#parts.join("") : this.#parts[0] ?? "";
    this.#parts.length = 0;
    return text;
  }

  #endLine(): void {
    if (!this.#started) {
      this.#emptyLine = true;
      return;
    }
    this.#line++;
    const state = this.#state;
    this.#state = "start";
    this.#started = false;
    if (this.#holdSlash) {
      throw new XaiopSyntaxError("incomplete Content escape (trailing backslash)", { line: this.#line });
    }
    if (state === "skip" || state === "annotation") {
      this.#dirty = true;
      return;
    }
    const text = this.#takeParts();
    const dot = (state === "head" || state === "raw") && text === ".";
    if (this.#live) {
      // The framer has already stripped one initial BOM; prevent stripping a second one.
      this.#live.feedLine(this.#line === 1 && text.startsWith("\uFEFF") ? `\uFEFF${text}` : text);
    } else if (state === "value") {
      this.#data.endContent(text, this.#line);
    } else if (!dot) {
      this.#data.structure(text, this.#line);
    }
    if (dot) {
      this.#closePhase();
    } else {
      this.#dirty = true;
    }
  }

  #closePhase(): void {
    this.#publish("dot");
    this.#data?.reset();
    this.#dirty = false;
  }

  #publish(boundary: XaiopSelectionContext["boundary"]): void {
    this.#phase++;
    if (!this.#subscriptions.length) return;
    const parsed = this.#live?.value();
    const root = parsed instanceof XaiopFragment ? parsed.entries : parsed;
    let retired = false;
    for (const sub of this.#subscriptions) {
      const raw = this.#data ? this.#data.read(sub.path) : lookup(root, sub.path);
      if (raw === undefined && !sub.present) continue;
      const context: XaiopSelectionContext = Object.freeze({
        path: sub.path, phase: this.#phase, line: this.#line, boundary,
      });
      try {
        this.#deliver(sub, raw, context);
        if (raw !== undefined && sub.options.take === "first") {
          sub.done = true;
          retired = true;
        }
      } catch (error) {
        if (!(error instanceof XaiopSelectorError) || !sub.options.onError) throw error;
        this.#invoke("onError", context, () => sub.options.onError(error));
      }
    }
    if (retired) {
      for (const sub of this.#subscriptions) {
        if (!sub.done) continue;
        sub.plan[sub.plan.length - 1].direct--;
        for (const step of sub.plan) step.active--;
      }
      this.#subscriptions = this.#subscriptions.filter((sub) => {
        if (sub.done) this.#data?.release(sub.path);
        return !sub.done;
      });
    }
  }

  #deliver(sub: Subscription, raw: unknown, context: XaiopSelectionContext): void {
    const { map, onValue, onMissing, constant } = sub.options;
    if (raw === undefined) {
      if (constant) throw new XaiopSelectorError("constant", "constant value disappeared", context);
      sub.present = false;
      if (onMissing) this.#invoke("onMissing", context, () => onMissing(context));
      return;
    }
    if (sub.accepts && !sub.accepts(raw)) {
      throw new XaiopSelectorError("type", "value does not match subscription type", context);
    }
    if (constant) {
      if (!sub.present) sub.baseline = cloneJson(raw);
      else if (!sameValue(sub.baseline, raw)) throw new XaiopSelectorError("constant", "constant value changed", context);
    }
    sub.present = true;
    let value = this.#data ? raw : cloneJson(raw);
    if (map) value = this.#invoke("map", context, () => map(value, context));
    this.#invoke("onValue", context, () => onValue(value, context));
  }

  #invoke<T>(callback: string, context: XaiopSelectionContext, run: () => T): T {
    try {
      const result = run();
      requireSync(result);
      return result;
    } catch (cause) {
      throw new XaiopSelectorError("handler", `${callback} callback failed`, { ...context, cause });
    }
  }
}
