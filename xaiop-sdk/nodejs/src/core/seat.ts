// @ts-nocheck
/**
 * Opt-in seats. Protocol stays 0.7.0. `seats: false` does not advertise slice/v1.
 * One socket is decided once, then demuxed. Each slice owns one checkpoint engine.
 */
import { DotCheckpointEngine } from "./checkpoint.js";
import { DecideGate } from "./byte-parse.js";
import {
  ControlIngest,
  encodeSessionFrame,
  encodeSliceFrame,
  XaiopControlError,
} from "./control.js";
import { encodeSync } from "./encode.js";

export const SEAT_CAPABILITY = "xaiop/slice/v1";

const OPS = new Set([
  "hello",
  "seq",
  "open",
  "yield",
  "ack",
  "resume",
  "snapshot",
  "leave",
  "abort",
]);

/**
 * @param {unknown} value
 * @param {any[]} path
 */
function dig(value, path) {
  let cur = value;
  for (let i = 0; i < path.length; i++) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[path[i]];
  }
  return cur;
}

/**
 * @param {any} root
 * @param {any[]} path
 * @param {any} node
 */
function plant(root, path, node) {
  if (!path.length) return node;
  let cur = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (cur[seg] == null || typeof cur[seg] !== "object") cur[seg] = {};
    cur = cur[seg];
  }
  cur[path[path.length - 1]] = node;
  return root;
}

/** @param {any[]} path */
function pathKey(path) {
  return JSON.stringify(path ?? []);
}

/** @param {string} text */
function wireSegments(text) {
  if (!text) return [];
  return text.split(">").filter((seg) => seg !== "");
}

/** Lines of the phase that just closed, excluding earlier phases. */
function lastPhaseLines(text) {
  const lines = String(text).split(/\r\n|\n|\r/);
  let lastDot = -1;
  let prevDot = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== ".") continue;
    prevDot = lastDot;
    lastDot = i;
  }
  const start = prevDot + 1;
  const end = lastDot < 0 ? lines.length : lastDot;
  return lines.slice(start, end);
}

/** @param {any[]|null|undefined} path */
function isPrefix(a, b) {
  if (!a || !b) return false;
  if (a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function watchCovers(watches, path) {
  if (!watches || !watches.length) return true;
  return watches.some((watch) => isPrefix(watch, path) || isPrefix(path, watch));
}

function filterWatched(value, watches) {
  if (!watches || !watches.length || value == null || typeof value !== "object" || Array.isArray(value)) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    const nested = [];
    let keep = false;
    let whole = false;
    for (const watch of watches) {
      if (!watch.length || watch[0] !== key) continue;
      keep = true;
      if (watch.length === 1) whole = true;
      else nested.push(watch.slice(1));
    }
    if (!keep) continue;
    out[key] = whole ? value[key] : filterWatched(value[key], nested);
  }
  return out;
}

function pathsConflict(a, b) {
  if (!a.length || !b.length) return false;
  return isPrefix(a, b) || isPrefix(b, a);
}

/** @param {unknown} value */
function normalizeHandlers(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter((fn) => typeof fn === "function");
}

/** @param {string} path */
function jsonPathSegments(path) {
  if (!path) return [];
  /** @type {string[]} */
  const out = [];
  for (const part of String(path).split(".")) {
    const bare = part.replace(/\[\d+\]/g, "");
    if (bare) out.push(bare);
  }
  return out;
}

/**
 * Shallow map or the live array. Values are the parent's own references.
 * @param {any} live
 * @param {string[]} container
 * @param {string[]|null} keys
 */
function pointerView(live, container, keys) {
  let parent = live;
  for (let i = 0; i < container.length; i++) {
    if (parent == null || typeof parent !== "object") return {};
    parent = parent[container[i]];
  }
  if (Array.isArray(parent)) return parent;
  if (!keys) return parent && typeof parent === "object" ? parent : {};
  const out = {};
  if (!parent || typeof parent !== "object") return out;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(parent, key)) out[key] = parent[key];
  }
  return out;
}

/**
 * A forward-sibling capture ends on a relocate, a phase dot, or a pop
 * that would leave the `#` line's depth. A later `#` inside that capture
 * is not another span call.
 * @param {string} line
 * @param {number} depth
 * @param {number} baseDepth
 */
function endsCapture(line, depth, baseDepth) {
  if (line === ".") return true;
  if (line.startsWith("=") || line.startsWith("@") || line.startsWith("!") || line.startsWith("?")) {
    return true;
  }
  if (line === "<" || (line.startsWith("<") && line.length > 1)) return depth <= baseDepth;
  return false;
}

/** @param {unknown} ret */
function remountValue(ret) {
  if (typeof ret === "string") {
    try {
      return JSON.parse(ret);
    } catch {
      return {};
    }
  }
  return ret;
}

/** Copy src onto dst. Callers that already hold dst see the write. */
function copyInto(dst, src) {
  if (dst === src) return;
  if (Array.isArray(dst) && Array.isArray(src)) {
    dst.length = 0;
    for (let i = 0; i < src.length; i++) dst.push(src[i]);
    return;
  }
  if (!dst || !src || typeof dst !== "object" || typeof src !== "object") return;
  if (Array.isArray(dst) || Array.isArray(src)) return;
  for (const key of Object.keys(dst)) {
    if (!Object.prototype.hasOwnProperty.call(src, key)) delete dst[key];
  }
  for (const key of Object.keys(src)) dst[key] = src[key];
}

/** Paths where `segments` can be descended as object keys. */
function fragmentHits(node, segments, prefix, out) {
  if (!segments.length || node == null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) fragmentHits(node[i], segments, prefix.concat(i), out);
    return;
  }
  let cur = node;
  let ok = true;
  for (let i = 0; i < segments.length; i++) {
    if (cur == null || typeof cur !== "object" || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, segments[i])) {
      ok = false;
      break;
    }
    cur = cur[segments[i]];
  }
  if (ok) out.push(prefix.concat(segments));
  for (const key of Object.keys(node)) fragmentHits(node[key], segments, prefix.concat(key), out);
}

/**
 * @param {string} text
 * @returns {string[]}
 */
/** Leading space before # is not a projection line. */
function paddedHash(line) {
  if (!line || (line[0] !== " " && line[0] !== "\t")) return false;
  const trimmed = line.trimStart();
  return trimmed.startsWith("#") && !trimmed.startsWith("#!");
}

function queueWrite(rec, text) {
  let src = (rec.writeCarry || "") + String(text ?? "");
  rec.writeCarry = "";
  if (src.endsWith("\r") && !src.endsWith("\r\n")) {
    const head = src.slice(0, -1);
    const cut = Math.max(head.lastIndexOf("\n"), head.lastIndexOf("\r"));
    if (cut < 0) {
      rec.writeCarry = src;
      return;
    }
    rec.writeCarry = src.slice(cut + 1);
    src = src.slice(0, cut + 1);
  }
  if (src && !src.endsWith("\n")) {
    const cut = Math.max(src.lastIndexOf("\n"), src.lastIndexOf("\r"));
    if (cut < 0) {
      rec.writeCarry = src;
      return;
    }
    rec.writeCarry = src.slice(cut + 1);
    src = src.slice(0, cut + 1);
  }
  for (const line of src.split(/\r\n|\n|\r/)) {
    if (line !== "") rec.queue.push(line);
  }
}

function openTail(text) {
  const lines = String(text).split(/\r\n|\n|\r/);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (!lines.length || lines[lines.length - 1] === ".") return false;
  return lines.some((line) => line !== "");
}

function completeLines(text, carryBox) {
  const src = carryBox.v + text;
  const lines = [];
  let i = 0;
  while (i < src.length) {
    const n = src.indexOf("\n", i);
    const r = src.indexOf("\r", i);
    let cut = -1;
    if (n >= 0 && r >= 0) cut = Math.min(n, r);
    else cut = n >= 0 ? n : r;
    if (cut < 0) {
      carryBox.v = src.slice(i);
      return lines;
    }
    if (src[cut] === "\r" && cut + 1 >= src.length) {
      carryBox.v = src.slice(i);
      return lines;
    }
    let end = cut;
    if (src[cut] === "\r" && src[cut + 1] === "\n") end = cut + 1;
    lines.push(src.slice(i, cut));
    i = end + 1;
  }
  carryBox.v = "";
  return lines;
}

export class SeatError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message || code);
    this.name = "SeatError";
    this.code = code;
  }
}

export class XaiopSession {
  /** @param {Record<string, any>} [opts] */
  constructor(opts = {}) {
    this.seatsEnabled = opts.seats === true;
    this.mode = opts.mode === "split" ? "split" : "cross";
    this.quantumLines = opts.quantumLines == null ? 32 : opts.quantumLines;
    this.maxHoldLines = opts.maxHoldLines == null ? 32 : opts.maxHoldLines;
    this.symbolKeys = opts.symbolKeys === true;
    this.sessionId = opts.sessionId || "sess";
    this.epoch = Number.isInteger(opts.epoch) ? opts.epoch : 0;
    this.role = opts.role || "duplex";
    /** @type {Map<string, any>} */
    this._byId = new Map();
    /** @type {Map<string, any>} */
    this._byIdentity = new Map();
    /** @type {any[]} */
    this._order = [];
    this._boundId = null;
    this._expectSeq = null;
    this._doubleStamp = false;
    this._seatMode = false;
    this._helloSeen = false;
    this._peerSlice = false;
    this._socketBudget = 0;
    this._socketBytes = 0;
    this._socketHot = false;
    this._onSocketBudget = null;
    this._held = "";
    this._lineCarry = { v: "" };
    this._spineStack = [];
    this._outbound = "";
    this._skipSpineBroadcast = false;
    this._graftsLifted = false;
    this._resumeLog = null;
    this._joins = [];
    this._mounts = [];
    this._listeners = { phase: [], state: [], enter: [], leave: [], abort: [] };
    this._onSeatError = typeof opts.onSeatError === "function" ? opts.onSeatError : null;
    this._annotationSpans = normalizeHandlers(opts.annotationSpan);
    this._closed = false;
    this._spine = this._makeEngine([]);
    this._order.push(this._spine);
    this._gate = typeof opts.onDecide === "function" ? new DecideGate(this.symbolKeys, [opts.onDecide]) : null;
    this._ingest = new ControlIngest({
      onSession: (body) => this._onSession(body),
      onSlice: opts.seats === true ? (body) => this._onSlice(body) : undefined,
      onSeq: () => {
        this._doubleStamp = true;
      },
      onControlError: (err) => {
        this._soft(err.code || "CONTROL_ERROR", err.message);
        if (err.code === "SLICE_FRAME_SPLIT") this._abortBound("SLICE_FRAME_SPLIT");
      },
    });
  }

  /** @returns {any} */
  get spine() {
    return this._spine.api;
  }

  capabilities() {
    const caps = [
      "xaiop/types/v1",
      "xaiop/session/v1",
      "xaiop/resume/v1",
      "xaiop/ack/v1",
      "xaiop/snapshot/v1",
      "xaiop/seq/v1",
    ];
    if (this.seatsEnabled) caps.push(SEAT_CAPABILITY);
    return caps;
  }

  /**
   * @param {Record<string, any>} opts
   */
  openSlice(opts = {}) {
    if (this._closed) throw new SeatError("LANE_CLOSED", "session is closed");
    if (!this.seatsEnabled) {
      throw new SeatError("SLICE_PEER_CAPABILITY", "seats are off");
    }
    if (this._helloSeen && !this._peerSlice) {
      throw new SeatError("SLICE_PEER_CAPABILITY", "peer did not advertise slice/v1");
    }
    if (opts.streamProcessing === false) {
      throw new SeatError("SEAT_REQUIRES_STREAM", "seats require stream processing");
    }
    const path = opts.path ? opts.path.slice() : [];
    const parent = opts.parent == null ? [] : opts.parent.slice();
    const role = opts.role || "producer";
    if (path.length && role !== "producer" && role !== "consumer") {
      throw new SeatError("SLICE_ROLE_INVALID", "child role must be producer or consumer");
    }
    if (opts.mount === true) {
      if (this._conflicts(path, parent) || this._mountConflicts(path)) {
        throw new SeatError("SEAT_PATH_CONFLICT", "mount overlaps a live path");
      }
      this._mounts.push(path.slice());
      return null;
    }
    if (this._conflicts(path, parent) || this._mountConflicts(path)) {
      throw new SeatError("SEAT_PATH_CONFLICT", "path overlaps a live slice");
    }
    if (this._cycle(path, parent)) {
      throw new SeatError("SLICE_PARENT_CYCLE", "parent chain must reach the spine");
    }
    const id = opts.id || `s${this._byId.size + 1}`;
    const rec = this._makeEngine(path, {
      id,
      parent,
      role,
      root: opts.root === "array" ? "array" : "object",
      token: opts.endpointToken || `tok-${id}`,
      mode: opts.mode === "split" ? "split" : this.mode,
      quantumLines: opts.quantumLines == null ? this.quantumLines : opts.quantumLines,
      mount: opts.mount === true,
      projection: false,
      annotationSpan: opts.annotationSpan,
    });
    rec.state = "partial";
    rec.reason = "hello";
    rec.transport = "up";
    this._emit(rec, "enter");
    this._emit(rec, "state");
    return rec.api;
  }

  /** @param {any[]} path @param {any[]|null} [parent] */
  seat(path, parent) {
    const key = `${pathKey(parent ?? [])}|${pathKey(path)}`;
    const rec = this._byIdentity.get(key);
    return rec ? rec.api : undefined;
  }

  /**
   * Feed inbound socket text. Control frames are peeled once.
   * @param {string} text
   */
  socketBudget(n) {
    this._socketBudget = typeof n === "number" && n > 0 ? n : 0;
    return this;
  }

  onSocketBudget(fn) {
    this._onSocketBudget = fn;
    return this;
  }

  _noteSocketBudget(n) {
    if (!this.seatsEnabled || this.mode !== "cross" || !this._socketBudget || !n) return;
    this._socketBytes += n;
    if (this._socketBytes >= this._socketBudget) {
      if (!this._socketHot) {
        this._socketHot = true;
        if (typeof this._onSocketBudget === "function") {
          this._onSocketBudget({ length: this._socketBytes, limit: this._socketBudget });
        }
      }
    } else {
      this._socketHot = false;
    }
  }

  ingest(text) {
    if (this._closed) throw new SeatError("LANE_CLOSED", "session is closed");
    this._noteSocketBudget(typeof text === "string" ? text.length : 0);
    if (this._gate) text = this._gate.push(text);
    this._ingest.pushInterleaved(text, (wire) => {
      if (this.seatsEnabled && !this._helloSeen) {
        this._held += wire;
        return;
      }
      this._feedDocument(wire, this._seatMode);
    });
    if (this.seatsEnabled && this._helloSeen && this._held) {
      const held = this._held;
      this._held = "";
      this._feedDocument(held, this._peerSlice ? this._seatMode : false);
    }
  }

  finish() {
    const wire = this._ingest.flush();
    this._feedDocument(wire, this._seatMode);
    for (const rec of this._order) {
      if (!openTail(rec.engine.buffer || "")) continue;
      if (rec.hasSpan) this._snapGrafts(rec);
      rec.engine.finish();
      rec.logSeq += 1;
      rec.phaseOpen = false;
      rec.emptyPhase = false;
      this._afterPhase(rec);
    }
  }

  /**
   * @param {{ paths: any[][], logSeq?: number, requirePresent?: boolean }} spec
   */
  join(spec) {
    const cut = spec.logSeq == null ? 1 : spec.logSeq;
    if (!Number.isInteger(cut) || cut < 1) {
      throw new SeatError("JOIN_CUT_INVALID", "join logSeq must be an integer >= 1");
    }
    const job = {
      paths: spec.paths.map((p) => p.slice()),
      cut,
      requirePresent: spec.requirePresent === true,
      status: "pending",
      result: null,
      code: null,
    };
    if (job.requirePresent) {
      for (const path of job.paths) {
        if (!this._find(path)) {
          job.status = "failed";
          job.code = "JOIN_SEAT_ABSENT";
          return this._joinApi(job);
        }
      }
    }
    this._joins.push(job);
    this._pumpJoins();
    return this._joinApi(job);
  }

  /**
   * @param {Record<string, any>} spec
   */
  parallel(spec) {
    const paths = spec.paths || [];
    const seats = [];
    for (const path of paths) {
      seats.push(
        this.openSlice({
          path,
          role: spec.role || "consumer",
          mode: spec.mode,
          quantumLines: spec.quantumLines,
        }),
      );
    }
    if ((spec.role || "consumer") === "producer" && spec.announce !== false) {
      const placeholder = {};
      for (const path of paths) plant(placeholder, path, {});
      this._spine.api.writePhase(placeholder);
    }
    const self = this;
    return {
      seats,
      seat(path) {
        return self.seat(path);
      },
      value() {
        return self.value();
      },
      join() {
        return self.join({ paths, logSeq: spec.joinLogSeq == null ? 1 : spec.joinLogSeq });
      },
    };
  }

  /**
   * @param {Record<string, any>} spec
   * @param {(ev: any) => void} handler
   */
  subscribe(spec, handler) {
    const paths = spec.paths || [];
    const fn = (ev) => {
      if (ev.type !== "enter" && ev.type !== "write" && ev.type !== "leave") return;
      if (spec.provisional !== true && ev.provisional) return;
      if (!paths.some((p) => isPrefix(p, ev.path) || pathKey(p) === pathKey(ev.path))) return;
      handler(ev);
    };
    this._listeners.enter.push(fn);
    this._listeners.phase.push((ev) => fn({ ...ev, type: "write" }));
    this._listeners.leave.push(fn);
    this._listeners.abort.push((ev) => fn({ ...ev, type: "leave" }));
    return () => {
      for (const key of ["enter", "phase", "leave", "abort"]) {
        this._listeners[key] = this._listeners[key].filter((f) => f !== fn);
      }
    };
  }

  /** @param {Record<string, any>} [opts] */
  lanes(opts = {}) {
    if (this._helloSeen && opts.mode && opts.mode !== this.mode) {
      throw new SeatError("LANE_MODE_LOCKED", "lane mode is locked");
    }
    if (opts.mode === "split" || opts.mode === "cross") this.mode = opts.mode;
    return this;
  }

  value() {
    const spineLive = this._spine.engine.liveValue();
    const base =
      spineLive && typeof spineLive === "object"
        ? spineLive
        : this._spine.engine.snapshot && typeof this._spine.engine.snapshot === "object"
          ? this._spine.engine.snapshot
          : {};
    let out = base;
    for (const rec of this._order) {
      if (rec === this._spine || !rec.attached || rec.projection) continue;
      if (this._spine.watches && this._spine.watches.length && !watchCovers(this._spine.watches, rec.path)) {
        if (out === base) out = Array.isArray(base) ? base.slice() : { ...base };
        if (rec.path.length === 1 && out && typeof out === "object") delete out[rec.path[0]];
        continue;
      }
      const child = rec.engine.liveValue();
      if (!child || typeof child !== "object") continue;
      if (rec.adopted && dig(base, rec.path) === rec.adopted) continue;
      if (rec.shellKeys) {
        if (out === base) out = Array.isArray(base) ? base.slice() : { ...base };
        plant(out, rec.path, { ...rec.shellKeys, ...child });
      } else {
        plant(out, rec.path, child);
      }
    }
    if (this._spine.watches && this._spine.watches.length) return filterWatched(out, this._spine.watches);
    return out;
  }

  close() {
    this._closed = true;
    for (const job of this._joins) {
      if (job.status === "pending") {
        job.status = "failed";
        job.code = "JOIN_SESSION_CLOSED";
      }
    }
  }

  /**
   * The cross socket went down. Split seats stay up. State and latched joins stay.
   * @param {string} [id] one seat alias; omit to mark the cross socket
   */
  transportDown(id) {
    this._markTransport(id, "down");
  }

  /** @param {string} [id] */
  transportUp(id) {
    this._markTransport(id, "up");
  }

  /** @param {string|undefined} id @param {string} transport */
  _markTransport(id, transport) {
    const rows = id
      ? [this._byId.get(id)].filter(Boolean)
      : this._order.filter((rec) => rec.mode !== "split");
    for (const rec of rows) rec.transport = transport;
  }

  /** Producer scheduler. Returns the wire that should go out on the cross socket. */
  takeOutbound() {
    this._schedule();
    const out = this._outbound;
    this._outbound = "";
    return out;
  }

  /** @param {string} [sessionId] */
  helloFrame(sessionId) {
    return encodeSessionFrame({
      sessionId: sessionId || this.sessionId,
      role: this.role,
      capabilities: this.capabilities(),
      epoch: this.epoch,
    });
  }

  /**
   * No argument returns the spine cursor. An identity returns that slice.
   * @param {{ path?: any[], parent?: any[]|null }} [identity]
   */
  getResumeState(identity) {
    const rec = identity ? this._find(identity.path || [], identity.parent || []) : this._spine;
    if (!rec) return undefined;
    return {
      sessionId: this.sessionId,
      parent: rec.parent.length ? rec.parent.slice() : null,
      path: rec.path.slice(),
      logSeq: rec.logSeq,
      epoch: rec.epoch,
    };
  }

  /**
   * Producer phases are recorded when `.` is sent. A yielded phase stays out of the log.
   * @param {import("./resume-log.js").ResumeWireLog|null} log
   */
  setResumeLog(log) {
    this._resumeLog = log || null;
    return this;
  }

  /**
   * Closed phases after `fromSeq`, plus the open phase from its first line when one was yielded.
   * @param {number} fromSeq
   * @param {{ path?: any[], parent?: any[]|null }} [identity]
   */
  resumeWire(fromSeq, identity) {
    const rec = identity ? this._find(identity.path || [], identity.parent || []) : this._spine;
    if (!rec) return "";
    const n = Number(fromSeq);
    const idn = {
      sessionId: this.sessionId,
      parent: rec.parent || [],
      path: rec.path.slice(),
      id: rec.id,
    };
    let out = this._resumeLog ? this._resumeLog.wiresAfter(n, idn) : "";
    if (rec.phaseSending && rec.openWire && rec.outSeq > n) {
      let rest = "";
      let take = 0;
      for (let i = rec.qAt; i < rec.queue.length; i++) {
        rest += `${rec.queue[i]}\n`;
        take += 1;
        if (rec.queue[i] === ".") break;
      }
      const wire = rec.openWire + rest;
      out +=
        encodeSliceFrame({
          op: "seq",
          sessionId: this.sessionId,
          id: rec.id,
          seq: rec.outSeq,
        }) + wire;
      if (take) rec.queue.splice(rec.qAt, take);
      if (wire.endsWith(".\n")) {
        rec.openWire = wire;
        rec.logSeq = rec.outSeq;
        rec.phaseSending = false;
        this._recordClosed(rec);
      } else {
        rec.openWire = wire;
      }
    }
    return out;
  }

  /** @param {any} rec */
  _recordClosed(rec) {
    const wire = rec.openWire || "";
    rec.openWire = "";
    if (!this._resumeLog || !wire) return;
    this._resumeLog.record({
      seq: rec.logSeq,
      wire,
      sessionId: this.sessionId,
      parent: rec.parent || [],
      path: rec.path || [],
      id: rec.id,
    });
  }

  /** @param {any[]} path */
  _mountConflicts(path) {
    return this._mounts.some((mounted) => pathsConflict(mounted, path));
  }

  /** @param {any} rec @param {any} region @param {any} view */
  _applyMount(rec, region, view) {
    if (!this._mounts.some((mounted) => pathKey(mounted) === pathKey(region.path))) return;
    const live = rec.engine.liveValue();
    if (!live || typeof live !== "object" || Array.isArray(live)) return;
    const rel = region.path.slice(rec.path.length);
    if (!rel.length) return;
    plant(live, rel, view);
  }

  /** @param {any} proj */
  _clearMount(proj) {
    if (!this._mounts.some((mounted) => pathKey(mounted) === pathKey(proj.path))) return;
    const owner = proj.ownerId ? this._byId.get(proj.ownerId) : this._spine;
    const live = owner && owner.engine.liveValue();
    if (!live || typeof live !== "object" || Array.isArray(live)) return;
    const rel = proj.path.slice((owner.path || []).length);
    if (!rel.length) return;
    let parent = live;
    for (let i = 0; i < rel.length - 1; i++) {
      if (!parent || typeof parent !== "object") return;
      parent = parent[rel[i]];
    }
    if (parent && typeof parent === "object" && !Array.isArray(parent)) delete parent[rel[rel.length - 1]];
  }

  /** @param {any[]} path @param {any[]} parent */
  _conflicts(path, parent = []) {
    for (const rec of this._order) {
      if (rec.projection || rec.state === "absent" || !rec.path.length || !path.length) continue;
      if (pathKey(rec.path) === pathKey(path)) return true;
      if (isPrefix(rec.path, path) && pathKey(parent) === pathKey(rec.path)) continue;
      if (isPrefix(path, rec.path) && pathKey(rec.parent) === pathKey(path)) continue;
      if (pathsConflict(rec.path, path)) return true;
    }
    return false;
  }

  /** @param {any[]} path @param {any[]} parent */
  _cycle(path, parent) {
    if (!parent.length) return false;
    const seen = new Set([pathKey(path)]);
    let cur = parent;
    while (cur && cur.length) {
      if (seen.has(pathKey(cur))) return true;
      seen.add(pathKey(cur));
      const rec = this._seatByPath(cur);
      if (!rec) return false;
      cur = rec.parent;
    }
    return false;
  }

  /** @param {any[]} path */
  _find(path, parent = []) {
    return this._byIdentity.get(`${pathKey(parent)}|${pathKey(path)}`);
  }

  /** @param {any[]} path */
  _seatByPath(path) {
    const key = pathKey(path);
    for (const rec of this._order) {
      if (pathKey(rec.path) === key) return rec;
    }
    return null;
  }

  /**
   * @param {any[]} path
   * @param {Record<string, any>} [meta]
   */
  _makeEngine(path, meta = {}) {
    const rec = {
      id: meta.id || (path.length ? "" : "spine"),
      path,
      parent: meta.parent || [],
      role: meta.role || "duplex",
      root: meta.root || "object",
      token: meta.token || "",
      mode: meta.mode || "cross",
      quantumLines: meta.quantumLines == null ? 32 : meta.quantumLines,
      mount: meta.mount === true,
      projection: meta.projection === true,
      state: path.length ? "absent" : "partial",
      reason: path.length ? "" : "hello",
      transport: "up",
      logSeq: 0,
      attached: path.length === 0,
      phaseOpen: false,
      epoch: this.epoch,
      queue: [],
      qAt: 0,
      outSeq: 0,
      phaseSending: false,
      sentInQuantum: 0,
      yielded: false,
      api: null,
      engine: null,
      spanCalls: [],
      hasSpan: false,
      lastEscapes: [],
      regionView: undefined,
    };
    const handlers = rec.projection
      ? []
      : this._annotationSpans.concat(normalizeHandlers(meta.annotationSpan));
    rec.hasSpan = handlers.length > 0;
    /** @type {Record<string, any>} */
    const hooks = {
      symbolKeys: this.symbolKeys,
      onChunk: (_diff, chunkMeta) => {
        const paths = chunkMeta && chunkMeta.typeCheckEscapePaths;
        rec.lastEscapes = Array.isArray(paths) ? paths.slice() : [];
      },
    };
    if (rec.hasSpan) {
      hooks.annotationSpan = (ann, view) => {
        let result = undefined;
        for (let i = 0; i < handlers.length; i++) {
          const ret = handlers[i](ann, view);
          if (ret === null) {
            result = null;
            break;
          }
          if (ret !== undefined) {
            result = ret;
            break;
          }
        }
        rec.spanCalls.push({ ret: result, view, ann });
        return result;
      };
    }
    rec.engine = new DotCheckpointEngine(hooks);
    rec.api = this._api(rec);
    if (rec.id) this._byId.set(rec.id, rec);
    this._byIdentity.set(`${pathKey(rec.parent)}|${pathKey(rec.path)}`, rec);
    if (path.length) this._order.push(rec);
    return rec;
  }

  /** @param {any} rec */
  _api(rec) {
    const self = this;
    return {
      get path() {
        return rec.path.slice();
      },
      get state() {
        return rec.state;
      },
      get reason() {
        return rec.reason;
      },
      get transport() {
        return rec.transport;
      },
      get logSeq() {
        return rec.logSeq;
      },
      phaseEvents() {
        return rec.phaseEvents || 0;
      },
      trace() {
        return {
          sessionId: self.sessionId,
          parent: rec.parent.length ? rec.parent.slice() : null,
          path: rec.path.slice(),
          logSeq: rec.logSeq,
          epoch: rec.epoch,
        };
      },
      value() {
        if (rec.emptyPhase) return null;
        if (rec.projection) {
          const view = rec.regionView === undefined ? {} : rec.regionView;
          if (rec.watches && rec.watches.length) return filterWatched(view, rec.watches);
          return view;
        }
        const live = rec.engine.liveValue();
        const resolved = live !== undefined ? live : rec.engine.committedSnapshot === undefined ? rec.engine.snapshot : rec.engine.committedSnapshot;
        if (rec.watches && rec.watches.length) return filterWatched(resolved, rec.watches);
        return resolved;
      },
      escapePaths() {
        return (rec.lastEscapes || []).slice();
      },
      read(opts = {}) {
        if (opts.provisional) return { value: rec.engine.liveValue(), provisional: true };
        return rec.engine.snapshot === undefined ? undefined : rec.engine.snapshot;
      },
      write(text) {
        if (self._closed || rec.state === "absent" && rec.reason === "aborted") {
          throw new SeatError("LANE_CLOSED", "lane is closed");
        }
        if (rec.role === "consumer") throw new SeatError("SLICE_WRITE_REJECTED", "consumer cannot write");
        queueWrite(rec, text);
      },
      writePhase(value) {
        let text = encodeSync(value);
        if (!/(^|\n)\.\n?$/.test(text)) text += (text.endsWith("\n") ? "" : "\n") + ".\n";
        this.write(text);
      },
      leave() {
        rec.state = "absent";
        rec.reason = "left";
        self._emit(rec, "leave");
        self._emit(rec, "state");
        self._failJoins(rec, "JOIN_SEAT_LEFT");
      },
      abort(code) {
        rec.openWire = "";
        rec.phaseSending = false;
        rec.queue = [];
        rec.qAt = 0;
        rec.state = "absent";
        rec.reason = "aborted";
        rec.code = code || "aborted";
        self._emit(rec, "abort");
        self._emit(rec, "state");
        self._failJoins(rec, "JOIN_SEAT_ABORTED");
      },
      budget(n) {
        rec.engine.budget(n);
        return this;
      },
      bufferLength() {
        return rec.engine.bufferStats().length;
      },
      onBudget(fn) {
        rec.engine.onBudget(fn);
        return this;
      },
      lineLimit(n) {
        rec.engine.lineLimit(n);
        return this;
      },
      treeLimit(n) {
        rec.engine.treeLimit(n);
        return this;
      },
      onLimit(fn) {
        rec.engine.onLimit(fn);
        return this;
      },
      compact(opts) {
        return rec.engine.compactCommitted(opts);
      },
      watch(path) {
        if (!Array.isArray(path)) throw new SeatError("SLICE_PAYLOAD", "watch path must be a segment list");
        if (!rec.watches) rec.watches = [];
        rec.watches.push(path.slice());
        if (rec.engine.watch) rec.engine.watch(path);
        return this;
      },
      retainEvents() {
        if (rec.engine.retainEvents) rec.engine.retainEvents();
        return this;
      },
      events() {
        return rec.engine.events ? rec.engine.events() : [];
      },
    };
  }

  /** @param {any} body */
  _onSession(body) {
    this._helloSeen = true;
    const caps = Array.isArray(body.capabilities) ? body.capabilities : [];
    this._peerSlice = caps.includes(SEAT_CAPABILITY);
    this._seatMode = this.seatsEnabled && this._peerSlice;
    if (body.sessionId) this.sessionId = body.sessionId;
    if (Number.isInteger(body.epoch)) this.epoch = body.epoch;
  }

  /** @param {any} body */
  _onSlice(body) {
    if (!body || typeof body.op !== "string") {
      this._soft("SLICE_PAYLOAD", "slice frame requires op");
      return;
    }
    if (!OPS.has(body.op)) {
      this._soft("SLICE_UNKNOWN_OP", `unknown slice op ${body.op}`);
      return;
    }
    if (!this._helloSeen) {
      this._soft("SLICE_NO_SESSION", "slice frame before session hello");
      return;
    }
    if (body.op === "hello") this._helloSlice(body);
    else if (body.op === "seq") this._seqSlice(body);
    else if (body.op === "open") this._boundId = body.id;
    else if (body.op === "yield") this._boundId = null;
    else if (body.op === "leave") this._leaveId(body.id);
    else if (body.op === "abort") this._abortId(body.id, body.code);
    else if (body.op === "ack") this._ack(body);
    else if (body.op === "resume") this._resume(body);
    else if (body.op === "snapshot") this._snapshot(body);
  }

  /** @param {any} body */
  _helloSlice(body) {
    const path = Array.isArray(body.path) ? body.path : [];
    const parent = body.parent == null ? [] : body.parent;
    if (!body.id || !body.sessionId || !body.role || !Number.isInteger(body.epoch)) {
      this._soft("SLICE_PAYLOAD", "hello is missing fields");
      return;
    }
    if (!path.length) {
      this._spine.id = body.id;
      this._spine.token = body.endpointToken || this._spine.token;
      this._spine.role = body.role || "duplex";
      this._byId.set(body.id, this._spine);
      this._spine.state = "partial";
      this._spine.reason = "hello";
      this._emit(this._spine, "enter");
      this._emit(this._spine, "state");
      return;
    }
    if (path.length && body.role !== "producer" && body.role !== "consumer") {
      this._soft("SLICE_ROLE_INVALID", "bad role");
      return;
    }
    if (body.epoch < this.epoch) {
      this._soft("SLICE_EPOCH_STALE", "stale epoch");
      return;
    }
    const existing = this._byId.get(body.id) || this._find(path, parent);
    if (existing && existing !== this._spine) {
      if (existing.state !== "absent") {
        if (body.epoch > existing.epoch) {
          this._soft("SLICE_HELLO_CONFLICT", "epoch bump requires leave or abort");
          return;
        }
        if (
          pathKey(existing.path) !== pathKey(path) ||
          pathKey(existing.parent) !== pathKey(parent) ||
          (existing.token && body.endpointToken && existing.token !== body.endpointToken)
        ) {
          this._soft(
            existing.token && body.endpointToken && existing.token !== body.endpointToken
              ? "SLICE_DUAL_WRITER"
              : "SLICE_HELLO_CONFLICT",
            "hello conflicts with a live slice",
          );
          return;
        }
        return;
      }
      if (body.epoch > existing.epoch) {
        existing.logSeq = 0;
        existing.epoch = body.epoch;
      }
      existing.state = "partial";
      existing.reason = "hello";
      if (body.endpointToken) existing.token = body.endpointToken;
      this._emit(existing, "enter");
      this._emit(existing, "state");
      return;
    }
    if (this._conflicts(path, parent)) {
      this._soft("SEAT_PATH_CONFLICT", "path overlaps");
      return;
    }
    if (this._cycle(path, parent)) {
      this._soft("SLICE_PARENT_CYCLE", "parent chain must reach the spine");
      return;
    }
    const rec = this._makeEngine(path, {
      id: body.id,
      parent,
      role: body.role,
      token: body.endpointToken || "",
      root: body.root === "array" ? "array" : "object",
    });
    rec.state = "partial";
    rec.parentAbsent = parent.length > 0 && !this._seatByPath(parent);
    rec.reason = rec.parentAbsent ? "parent-absent" : "hello";
    rec.epoch = body.epoch;
    this._emit(rec, "enter");
    this._emit(rec, "state");
    this._releaseChildren(path);
  }

  /** @param {any[]} path */
  _releaseChildren(path) {
    const parentRec = this._seatByPath(path);
    if (!parentRec || parentRec.state === "absent") return;
    for (const rec of this._order) {
      if (!rec.parentAbsent || pathKey(rec.parent) !== pathKey(path)) continue;
      if (this._cycle(rec.path, rec.parent)) continue;
      rec.parentAbsent = false;
      rec.reason = "hello";
      rec.state = "partial";
      this._emit(rec, "state");
      this._refreshOne(rec);
    }
  }

  /** @param {any} body */
  _seqSlice(body) {
    const rec = this._byId.get(body.id);
    if (!rec) {
      this._soft("SLICE_NOT_FOUND", "seq for unknown slice");
      return;
    }
    const n = Number(body.seq);
    if (!Number.isInteger(n) || n < 1) {
      this._soft("SLICE_PAYLOAD", "bad seq");
      return;
    }
    if (this._doubleStamp) {
      this._doubleStamp = false;
      this._soft("SLICE_SEQ_DOUBLE", "seq stamped twice");
    }
    if (rec.logSeq !== 0 && n !== rec.logSeq + 1 && rec.phaseOpen === false && n !== rec.logSeq + 1) {
      if (n !== rec.logSeq + 1) {
        this._soft("SLICE_SEQ_GAP", "slice seq gap");
        return;
      }
    }
    if (n !== rec.logSeq + 1 && !(rec.logSeq === 0 && n === 1)) {
      this._soft("SLICE_SEQ_GAP", "slice seq gap");
      return;
    }
    this._boundId = body.id;
    this._expectSeq = n;
    rec.phaseOpen = true;
    if (rec.state === "steady") {
      rec.state = "partial";
      rec.reason = "phase-open";
      this._emit(rec, "state");
    }
  }

  /**
   * @param {string} wire
   * @param {boolean} seated
   */
  _feedDocument(wire, seated) {
    const lines = completeLines(wire, this._lineCarry);
    for (const line of lines) {
      if (seated && !this._boundId) {
        this._soft("SLICE_UNBOUND_LINE", "document line without a slice binding");
        continue;
      }
      const rec = seated ? this._byId.get(this._boundId) : this._spine;
      if (!rec) continue;
      if (!rec.path.length && this._skipSpineBroadcast) {
        if (line !== ".") continue;
        this._skipSpineBroadcast = false;
        this._closePhase(rec);
        continue;
      }
      if (!rec.path.length && line.startsWith("!") && line.length > 1) {
        const action = this._broadcastAction(line.slice(1));
        if (action === "skip") {
          this._skipSpineBroadcast = true;
          continue;
        }
        if (action === "lift") this._liftGrafts();
      }
      if (!rec.path.length && this._blocksSpine(line)) continue;
      if (this.seatsEnabled && paddedHash(line)) continue;
      if (line === "." && rec.hasSpan) this._snapGrafts(rec);
      rec.engine.push(`${line}\n`);
      if (line === ".") this._closePhase(rec);
    }
  }

  /** @param {any} rec */
  _closePhase(rec) {
    if (this._graftsLifted) this._restoreGrafts();
    if (this._expectSeq != null) rec.logSeq = this._expectSeq;
    else rec.logSeq += 1;
    rec.phaseOpen = false;
    rec.emptyPhase = lastPhaseLines(rec.engine.buffer || "").every((line) => line === "");
    this._afterPhase(rec);
    this._boundId = null;
    this._expectSeq = null;
  }

  _attachedSeats() {
    return this._order.filter(
      (rec) => rec !== this._spine && rec.attached && !rec.projection && rec.path.length,
    );
  }

  /**
   * @param {string} pathText
   * @returns {"plain"|"skip"|"lift"}
   */
  _broadcastAction(pathText) {
    const segments = wireSegments(pathText);
    if (!segments.length) return "plain";
    const tree = this._spine.engine.liveValue();
    const hits = [];
    fragmentHits(tree, segments, [], hits);
    let inside = 0;
    let outside = 0;
    for (const hit of hits) {
      if (this._hitInsideSeat(hit)) inside += 1;
      else outside += 1;
    }
    if (inside === 0) return "plain";
    if (outside === 0) return "skip";
    return "lift";
  }

  /** @param {any[]} path */
  _hitInsideSeat(path) {
    return this._attachedSeats().some((rec) => isPrefix(rec.path, path));
  }

  _liftGrafts() {
    const spineVal = this._spine.engine.liveValue();
    if (!spineVal || typeof spineVal !== "object") return;
    for (const rec of this._attachedSeats()) {
      const node = dig(spineVal, rec.path);
      if (node == null) continue;
      rec._held = node;
      plant(spineVal, rec.path, rec.root === "array" ? [] : {});
      rec._lifted = true;
      this._graftsLifted = true;
    }
  }

  _restoreGrafts() {
    const spineVal = this._spine.engine.liveValue();
    for (const rec of this._order) {
      if (!rec._lifted) continue;
      if (spineVal && typeof spineVal === "object" && rec._held && typeof rec._held === "object") {
        plant(spineVal, rec.path, rec._held);
      }
      rec._lifted = false;
      rec._held = null;
    }
    this._graftsLifted = false;
  }

  /** @param {string[]} path */
  _hitsSeat(path) {
    return this._attachedSeats().some(
      (rec) => pathKey(rec.path) === pathKey(path) || (isPrefix(rec.path, path) && rec.path.length < path.length),
    );
  }

  /**
   * Drop a spine line that would write inside an attached seat.
   * @param {string} line
   */
  _blocksSpine(line) {
    const enterNamed = line.startsWith(">") && line.length > 1 && !(line.endsWith("-") && line.length > 2);
    if (line.startsWith("@") || line.startsWith("=")) {
      if (this._hitsSeat(wireSegments(line.slice(1)))) {
        this._soft("SEAT_SPINE_INTRUSION", "spine write entered a seat");
        return true;
      }
    } else if (enterNamed && this._hitsSeat(this._spineStack.concat(line.slice(1)))) {
      this._soft("SEAT_SPINE_INTRUSION", "spine write entered a seat");
      return true;
    } else if (
      this._hitsSeat(this._spineStack) &&
      line !== "." &&
      line !== "<" &&
      !line.startsWith("<") &&
      !line.startsWith("&")
    ) {
      this._soft("SEAT_SPINE_INTRUSION", "spine write entered a seat");
      return true;
    }
    this._moveSpineCursor(line);
    return false;
  }

  /** @param {string} line */
  _moveSpineCursor(line) {
    if (line === ".") {
      this._spineStack = [];
      return;
    }
    if (line === ">" || line === "-") {
      this._spineStack.push("");
      return;
    }
    if (line.startsWith(">") && line.endsWith("-") && line.length > 2) {
      this._spineStack.push(line.slice(1, -1));
      return;
    }
    if (line.startsWith(">") && line.length > 1) {
      this._spineStack.push(line.slice(1));
      return;
    }
    if (line === "<") {
      this._spineStack.pop();
      return;
    }
    if (line.startsWith("<")) {
      const name = line.slice(1);
      while (this._spineStack.length && this._spineStack[this._spineStack.length - 1] !== name) {
        this._spineStack.pop();
      }
      this._spineStack.pop();
      return;
    }
    if (line.startsWith("=") || line.startsWith("@")) this._spineStack = wireSegments(line.slice(1));
  }

  /** @param {any} rec */
  _afterPhase(rec) {
    rec.phaseEvents = (rec.phaseEvents || 0) + 1;
    this._applySpanGraftPolicy(rec);
    if (rec.path.length === 0) this._refreshGrafts();
    else this._refreshOne(rec);
    if (rec.attached && !rec.phaseOpen) {
      rec.state = "steady";
      rec.reason = "phase-closed";
    }
    this._emit(rec, "phase");
    this._emit(rec, "state");
    this._noteProjections(rec);
    this._pumpJoins();
    rec.spanCalls = [];
  }

  _refreshGrafts() {
    for (const rec of this._order) {
      if (rec === this._spine || rec.projection) continue;
      this._refreshOne(rec);
    }
  }

  /** @param {any} rec */
  _refreshOne(rec) {
    if (rec.parentAbsent) {
      rec.attached = false;
      rec.state = "partial";
      rec.reason = "parent-absent";
      return;
    }
    const spineVal = this._spine.engine.liveValue() || this._spine.engine.snapshot;
    const node = dig(spineVal, rec.path);
    const wantArray = rec.root === "array";
    const ok = wantArray ? Array.isArray(node) : node != null && typeof node === "object" && !Array.isArray(node);
    if (!ok) {
      if (node != null) {
        rec.attached = false;
        rec.state = "partial";
        rec.reason = "root-mismatch";
        this._soft("SEAT_ROOT_MISMATCH", "root kind does not match");
        return;
      }
      if (rec.attached) {
        rec.attached = false;
        rec.state = "partial";
        rec.reason = "path-lost";
        return;
      }
      if (rec.logSeq > 0 || rec.phaseOpen) {
        rec.reason = "orphan";
        rec.state = "partial";
      }
      return;
    }
    const wasAttached = rec.attached;
    const child = rec.engine.liveValue();
    const emptyAdopt =
      node &&
      child &&
      typeof node === "object" &&
      typeof child === "object" &&
      node !== child &&
      ((wantArray && Array.isArray(node) && node.length === 0 && Array.isArray(child)) ||
        (!wantArray && !Array.isArray(node) && !Array.isArray(child) && Object.keys(node).length === 0));
    const plainShell =
      !wasAttached &&
      !emptyAdopt &&
      child &&
      node &&
      typeof node === "object" &&
      !Array.isArray(node) &&
      !Array.isArray(child) &&
      Object.keys(node).length > 0;
    if (rec.adopted && node === rec.adopted && child && typeof child === "object") {
      copyInto(rec.adopted, child);
    } else if (emptyAdopt) {
      if (spineVal && typeof spineVal === "object") plant(spineVal, rec.path, child);
      rec.adopted = child;
      rec.shellNode = null;
      rec.shellKeys = null;
    } else if (plainShell) {
      rec.shellNode = node;
      rec.shellKeys = { ...node };
    } else if (wasAttached && child && typeof child === "object" && node !== child && node !== rec.shellNode) {
      this._soft("SEAT_SPAN_COVERS_GRAFT", "span did not replace an attached graft");
      if (spineVal && typeof spineVal === "object") plant(spineVal, rec.path, child);
      rec.shellNode = null;
      rec.shellKeys = null;
    } else if (!rec.shellNode && child && typeof child === "object" && spineVal && typeof spineVal === "object") {
      plant(spineVal, rec.path, child);
    }
    rec.attached = true;
    if (!rec.phaseOpen && rec.logSeq > 0 && rec.state !== "steady") {
      rec.state = "steady";
      rec.reason = "attached";
      this._emit(rec, "state");
    }
  }

  /** @param {any} rec */
  _snapGrafts(rec) {
    const spineVal = this._spine.engine.liveValue();
    for (const graft of this._attachedSeats()) {
      if (rec !== this._spine && !isPrefix(rec.path, graft.path)) continue;
      const node = dig(spineVal, graft.path);
      graft._spanNode = node;
      graft._spanSnap = node && typeof node === "object" ? structuredClone(node) : node;
    }
  }

  /** @param {any} graft */
  _restoreGraftSnap(graft) {
    if (!graft._spanNode || typeof graft._spanNode !== "object") return;
    const spineVal = this._spine.engine.liveValue();
    if (!spineVal || typeof spineVal !== "object") return;
    const node = dig(spineVal, graft.path);
    if (node === graft._spanNode) copyInto(node, graft._spanSnap);
    else {
      plant(spineVal, graft.path, graft._spanNode);
      copyInto(graft._spanNode, graft._spanSnap);
    }
  }

  /** @param {any[]} path */
  _graftExact(path) {
    for (const graft of this._attachedSeats()) {
      if (pathKey(graft.path) === pathKey(path)) return graft;
    }
    return null;
  }

  /** @param {any[]} path */
  _graftCovering(path) {
    let found = null;
    for (const graft of this._attachedSeats()) {
      if (!isPrefix(graft.path, path)) continue;
      if (!found || graft.path.length > found.path.length) found = graft;
    }
    return found;
  }

  /**
   * @param {any} owner
   * @param {string[]} container
   * @param {any} obj
   * @param {any[]} graftPath
   */
  _remountHits(owner, container, obj, graftPath) {
    const prefix = owner.path.concat(container);
    if (isPrefix(graftPath, prefix) && graftPath.length < prefix.length) return true;
    if (!isPrefix(prefix, graftPath)) return false;
    const rest = graftPath.slice(prefix.length);
    if (!rest.length) return true;
    let cur = obj;
    for (let i = 0; i < rest.length; i++) {
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) return false;
      if (!Object.prototype.hasOwnProperty.call(cur, rest[i])) return false;
      cur = cur[rest[i]];
    }
    return true;
  }

  /** @param {any} rec */
  _applySpanGraftPolicy(rec) {
    const calls = rec.spanCalls || [];
    if (!calls.length) return;
    const live = rec.engine.liveValue();
    let reported = false;
    const report = () => {
      if (reported) return;
      reported = true;
      this._soft("SEAT_SPAN_COVERS_GRAFT", "span did not replace an attached graft");
    };
    for (const call of calls) {
      const container = jsonPathSegments(call.view && call.view.path);
      if (call.ret === null) this._dropCaptured(rec, live, container, call.view && call.view.json, report);
      else if (call.ret !== undefined) this._shieldRemount(rec, container, remountValue(call.ret), report);
    }
  }

  /**
   * @param {any} rec
   * @param {any} live
   * @param {string[]} container
   * @param {any} json
   * @param {() => void} report
   */
  _dropCaptured(rec, live, container, json, report) {
    if (!json || typeof json !== "object" || Array.isArray(json)) return;
    const containerPath = rec.path.concat(container);
    const inside = this._graftCovering(containerPath);
    if (inside && pathKey(inside.path) !== pathKey(containerPath)) {
      report();
      this._restoreGraftSnap(inside);
      return;
    }
    if (this._graftExact(containerPath)) {
      report();
      this._restoreGraftSnap(this._graftExact(containerPath));
      return;
    }
    let parent = live;
    for (let i = 0; i < container.length; i++) {
      if (!parent || typeof parent !== "object") return;
      parent = parent[container[i]];
    }
    for (const key of Object.keys(json)) {
      const path = containerPath.concat(key);
      const exact = this._graftExact(path);
      const deeper = this._attachedSeats().filter((graft) => isPrefix(path, graft.path));
      if (exact || deeper.length) {
        report();
        if (exact) this._restoreGraftSnap(exact);
        for (const graft of deeper) this._restoreGraftSnap(graft);
        if (!exact && json[key] && typeof json[key] === "object" && !Array.isArray(json[key])) {
          this._dropCaptured(rec, live, container.concat(key), json[key], report);
        }
        continue;
      }
      if (parent && typeof parent === "object" && !Array.isArray(parent)) delete parent[key];
    }
  }

  /**
   * @param {any} rec
   * @param {string[]} container
   * @param {any} obj
   * @param {() => void} report
   */
  _shieldRemount(rec, container, obj, report) {
    if (!obj || typeof obj !== "object") return;
    for (const graft of this._attachedSeats()) {
      if (!this._remountHits(rec, container, obj, graft.path)) continue;
      report();
      this._restoreGraftSnap(graft);
    }
  }

  /** @param {any[]} regions @param {number} depth @param {string} key */
  _addRegionKey(regions, depth, key) {
    for (let i = regions.length - 1; i >= 0; i--) {
      if (!regions[i].name || regions[i].depth !== depth) continue;
      if (!regions[i].keys.includes(key)) regions[i].keys.push(key);
      return;
    }
  }

  /** @param {any[]} regions @param {any[]} calls */
  _applySpanLiveness(regions, calls) {
    for (const region of regions) region.live = true;
    if (!calls.length) return;
    let callAt = 0;
    let site = null;
    for (const region of regions) {
      if (!region.enclosed) {
        site = region;
        region.span = calls[callAt] || null;
        callAt += 1;
      } else {
        region.enclosedBy = site;
      }
      const call = region.span || (region.enclosedBy && region.enclosedBy.span);
      if (!call) continue;
      if (call.ret === null) region.live = false;
      else if (call.ret !== undefined) {
        region.live = !!region.span && !!region.name;
        if (region.span) region.remount = remountValue(call.ret);
      }
    }
  }

  /** @param {any} rec @param {any} region */
  _regionView(rec, region) {
    const live = rec.engine.liveValue();
    let container = region.container;
    let keys = region.keys;
    if (region.remount && typeof region.remount === "object") {
      container = jsonPathSegments(region.span && region.span.view ? region.span.view.path : "");
      if (Array.isArray(region.remount)) return pointerView(live, container, null);
      keys = Object.keys(region.remount);
    }
    return pointerView(live, container, keys);
  }

  /** @param {any} rec */
  _noteProjections(rec) {
    const lines = lastPhaseLines(rec.engine.buffer || "");
    const regions = [];
    const stack = [];
    const keyStack = [];
    let depth = 0;
    let capture = null;
    for (const line of lines) {
      if (capture && endsCapture(line, depth, capture.base)) capture = null;
      if (line.startsWith("#") && !line.startsWith("#!")) {
        const enclosed = capture != null;
        const name = line.slice(1).trim();
        let parentPath = rec.path.slice();
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i].depth < depth) {
            parentPath = stack[i].path;
            break;
          }
        }
        const path = name ? parentPath.concat([name]) : parentPath.slice();
        const region = {
          name,
          depth,
          path,
          container: keyStack.filter((key) => key !== ""),
          keys: [],
          id: name ? `proj:${rec.id}:${pathKey(path)}` : "",
          live: true,
          enclosed,
        };
        regions.push(region);
        if (name) stack.push({ depth, path });
        if (!enclosed) capture = { base: depth };
        continue;
      }
      if (line === ">" || line === "-") {
        depth += 1;
        keyStack.push("");
        continue;
      }
      if (line.startsWith(">") && line.endsWith("-") && line.length > 2) {
        const key = line.slice(1, -1);
        this._addRegionKey(regions, depth, key);
        depth += 1;
        keyStack.push(key);
        continue;
      }
      if (line.startsWith(">") && line.length > 1) {
        const key = line.slice(1);
        this._addRegionKey(regions, depth, key);
        depth += 1;
        keyStack.push(key);
        continue;
      }
      if (line === "<" || (line.startsWith("<") && line.length > 1)) {
        depth = Math.max(0, depth - 1);
        keyStack.pop();
        while (stack.length && stack[stack.length - 1].depth > depth) stack.pop();
        continue;
      }
      const colon = line.indexOf(":");
      if (
        colon > 0 &&
        !line.startsWith("!") &&
        !line.startsWith("@") &&
        !line.startsWith("=") &&
        !line.startsWith("&") &&
        !line.startsWith("?")
      ) {
        this._addRegionKey(regions, depth, line.slice(0, colon));
      }
    }
    this._applySpanLiveness(regions, rec.spanCalls || []);
    const seen = new Set();
    for (const region of regions) {
      if (!region.name) {
        this._soft("PROJECTION_NAME_EMPTY", "empty projection name");
        continue;
      }
      if (!region.live) continue;
      if (seen.has(region.id)) {
        this._soft("PROJECTION_NAME_DUP", "duplicate projection name");
        continue;
      }
      seen.add(region.id);
      this._touchProjection(rec, region);
    }
    for (const other of this._order) {
      if (!other.projection || other.state === "absent" || other.ownerId !== rec.id) continue;
      if (seen.has(other.id)) continue;
      other.state = "absent";
      other.reason = "left";
      other.attached = false;
      this._clearMount(other);
      this._emit(other, "leave");
    }
  }

  /** @param {any} rec @param {any} region */
  _touchProjection(rec, region) {
    const view = this._regionView(rec, region);
    this._applyMount(rec, region, view);
    const existing = this._byId.get(region.id);
    if (existing) {
      existing.ownerId = rec.id;
      existing.logSeq = rec.logSeq;
      existing.attached = true;
      existing.regionView = view;
      if (existing.state === "absent") {
        existing.state = "partial";
        existing.reason = "projected";
        this._emit(existing, "enter");
      }
      return;
    }
    const proj = this._makeEngine(region.path, {
      id: region.id,
      parent: region.path.slice(0, -1),
      role: "consumer",
      projection: true,
    });
    proj.ownerId = rec.id;
    proj.regionView = view;
    proj.state = "partial";
    proj.reason = "projected";
    proj.attached = true;
    proj.logSeq = rec.logSeq;
    this._emit(proj, "enter");
  }

  _pumpJoins() {
    for (const job of this._joins) {
      if (job.status !== "pending") continue;
      const snaps = [];
      let ready = true;
      for (const path of job.paths) {
        const rec = this._find(path);
        if (!rec || rec.logSeq < job.cut) {
          ready = false;
          break;
        }
        const value = rec.emptyPhase ? null : (rec.engine.committedSnapshot ?? rec.engine.liveValue());
        if (value === undefined) {
          ready = false;
          break;
        }
        snaps.push({ path: path.slice(), value: structuredClone(value) });
      }
      if (ready) {
        job.status = "satisfied";
        job.result = snaps;
      }
    }
  }

  /** @param {any} rec @param {string} code */
  _failJoins(rec, code) {
    for (const job of this._joins) {
      if (job.status !== "pending") continue;
      if (job.paths.some((p) => pathKey(p) === pathKey(rec.path))) {
        job.status = "failed";
        job.code = code;
      }
    }
  }

  /** @param {any} job */
  _joinApi(job) {
    return {
      get status() {
        return job.status;
      },
      get code() {
        return job.code;
      },
      result() {
        return job.result;
      },
      abort() {
        if (job.status === "pending") {
          job.status = "failed";
          job.code = "JOIN_ABORTED";
        }
      },
    };
  }

  _abortBound(code) {
    const rec = this._boundId ? this._byId.get(this._boundId) : null;
    this._boundId = null;
    this._expectSeq = null;
    if (rec && rec.state !== "absent") rec.api.abort(code);
  }

  /** @param {string} code @param {string} message */
  _soft(code, message) {
    const err = new SeatError(code, message);
    if (this._onSeatError) this._onSeatError(err);
  }

  /** @param {any} rec @param {string} type */
  _emit(rec, type) {
    const ev = {
      type: type === "phase" ? "phase" : type,
      sessionId: this.sessionId,
      parent: rec.parent.length ? rec.parent.slice() : null,
      path: rec.path.slice(),
      logSeq: rec.logSeq,
      state: rec.state,
      reason: rec.reason,
      provisional: false,
      value: type === "phase" ? rec.api.value() : undefined,
      code: rec.code,
    };
    const list = this._listeners[type] || [];
    for (const fn of list) fn(ev);
  }

  _schedule() {
    if (this.seatsEnabled && !this._peerSlice) return;
    const pending = (rec) => rec.qAt < rec.queue.length;
    const ready = this._order.filter((rec) => pending(rec) && rec.role !== "consumer");
    if (!ready.length) return;
    if (!this.seatsEnabled || this.mode === "split" || ready.length === 1) {
      for (const rec of ready) {
        while (rec.qAt < rec.queue.length) this._emitQueued(rec, rec.queue.length - rec.qAt);
      }
      return;
    }
    let guard = 0;
    while (ready.some(pending) && guard < 100000) {
      guard++;
      for (const rec of ready) {
        if (!pending(rec)) continue;
        if (rec.pausedOpen && ready.some((other) => other !== rec && pending(other))) {
          this._outbound += encodeSliceFrame({
            op: "yield",
            sessionId: this.sessionId,
            id: rec.id,
          });
          rec.pausedOpen = false;
          continue;
        }
        const quantum = rec.quantumLines === 0 ? this.maxHoldLines : rec.quantumLines;
        const n = Math.min(quantum, this.maxHoldLines, rec.queue.length - rec.qAt);
        this._emitQueued(rec, n);
      }
    }
  }

  /** @param {any} rec @param {number} n */
  _emitQueued(rec, n) {
    if (!n) return;
    if (!this.seatsEnabled) {
      for (let i = 0; i < n && rec.qAt < rec.queue.length; i++) {
        this._outbound += `${rec.queue[rec.qAt++]}\n`;
      }
      this._compactQueue(rec);
      return;
    }
    if (!rec.phaseSending) {
      rec.outSeq += 1;
      this._outbound += encodeSliceFrame({
        op: "seq",
        sessionId: this.sessionId,
        id: rec.id,
        seq: rec.outSeq,
      });
      rec.phaseSending = true;
    } else {
      this._outbound += encodeSliceFrame({
        op: "open",
        sessionId: this.sessionId,
        id: rec.id,
      });
    }
    for (let i = 0; i < n && rec.qAt < rec.queue.length; i++) {
      const line = rec.queue[rec.qAt++];
      this._outbound += `${line}\n`;
      rec.openWire = (rec.openWire || "") + `${line}\n`;
      if (line === ".") {
        rec.phaseSending = false;
        rec.logSeq = rec.outSeq;
        this._recordClosed(rec);
        break;
      }
    }
    if (rec.phaseSending && rec.qAt < rec.queue.length) {
      this._outbound += encodeSliceFrame({
        op: "yield",
        sessionId: this.sessionId,
        id: rec.id,
      });
      rec.pausedOpen = false;
    } else {
      rec.pausedOpen = rec.phaseSending;
    }
    this._compactQueue(rec);
  }

  /** @param {any} rec */
  _compactQueue(rec) {
    if (rec.qAt > 64 && rec.qAt * 2 > rec.queue.length) {
      rec.queue = rec.queue.slice(rec.qAt);
      rec.qAt = 0;
    }
  }

  /** @param {string} id */
  _leaveId(id) {
    const rec = this._byId.get(id);
    if (!rec) return;
    rec.api.leave();
    this._boundId = null;
  }

  /** @param {string} id @param {string} code */
  _abortId(id, code) {
    const rec = this._byId.get(id);
    if (!rec) return;
    rec.api.abort(code);
    this._boundId = null;
  }

  /** @param {any} body */
  _ack(body) {
    const rec = this._byId.get(body.id);
    if (!rec) return;
    if (Number(body.seq) > rec.logSeq) this._soft("SLICE_ACK_AHEAD", "ack ahead");
  }

  /** @param {any} body */
  _resume(body) {
    const rec = this._byId.get(body.id) || this._find(body.path || [], body.parent || []);
    if (!rec) {
      this._soft("SLICE_NOT_FOUND", "resume target missing");
      return;
    }
    const fromSeq = Number(body.fromSeq);
    if (!Number.isInteger(fromSeq) || fromSeq < 0) {
      this._soft("SLICE_PAYLOAD", "bad resume");
      return;
    }
    if (fromSeq > rec.logSeq) {
      this._soft("SLICE_RESUME_FUTURE", "fromSeq is in the future");
      return;
    }
    const path = Array.isArray(body.path) ? body.path : [];
    const parent = body.parent == null ? [] : body.parent;
    if (
      pathKey(rec.path) !== pathKey(path) ||
      pathKey(rec.parent) !== pathKey(parent) ||
      (Number.isInteger(body.epoch) && body.epoch !== rec.epoch)
    ) {
      this._soft("SLICE_RESUME_MISMATCH", "resume identity mismatch");
      return;
    }
    rec.resumeFrom = fromSeq;
    rec.transport = "up";
  }

  /** @param {any} body */
  _snapshot(body) {
    const rec = this._byId.get(body.id);
    if (!rec) {
      this._soft("SLICE_NOT_FOUND", "snapshot target missing");
      return;
    }
    const seq = Number(body.seq);
    if (!Number.isInteger(seq) || seq !== rec.resumeFrom || !Object.prototype.hasOwnProperty.call(body, "tree")) {
      this._soft("SLICE_RESUME_MISMATCH", "snapshot seq does not match resume");
      return;
    }
    if (rec.logSeq > 0) return;
    if (body.tree == null) {
      rec.emptyPhase = true;
      rec.logSeq = seq;
      rec.phaseOpen = false;
      return;
    }
    let wire;
    try {
      wire = encodeSync(body.tree);
    } catch {
      this._soft("SLICE_PAYLOAD", "snapshot tree");
      return;
    }
    if (!wire.endsWith("\n")) wire += "\n";
    rec.engine.push(wire);
    if (!/(^|\n)\.\r?\n?$/.test(wire)) rec.engine.push(".\n");
    rec.emptyPhase = false;
    rec.logSeq = seq;
    rec.phaseOpen = false;
    if (rec.path.length) this._refreshOne(rec);
  }
}
