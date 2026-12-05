// @ts-nocheck
/**
 * Outbound phase wire log for producer-side resume.
 *
 * Seq here is the **session-log** sequence (one entry per completed logical
 * phase). On `resume{ fromSeq }`, replay `wiresAfter(fromSeq)` — each entry is
 * prefixed with `#!xaiop/seq/v1` so the consumer gets `meta.logSeq` (not only
 * connection-local `meta.seq`).
 *
 * Historical Diffs are not stored — only wire text (and optional committed JSON).
 */

import { encodeSliceFrame, stampWireWithLogSeq } from "./control.js";

export class ResumeWireLog {
  constructor() {
    /** @type {{ seq: number, wire: string, committed?: unknown, sessionId?: string, parent?: any[], path?: any[], id?: string }[]} */
    this._entries = [];
    /** @type {Map<string, { seq: number, wire: string, committed?: unknown, sessionId?: string, parent?: any[], path?: any[], id?: string }[]>} */
    this._lanes = new Map();
  }

  get size() {
    return this._entries.length;
  }

  /** Highest recorded seq, or 0 if empty. */
  get highestSeq() {
    if (this._entries.length === 0) return 0;
    return this._entries[this._entries.length - 1].seq;
  }

  /**
   * @param {{ seq: number, wire: string, committed?: unknown }} entry
   * @returns {this}
   */
  record(entry) {
    if (!entry || !Number.isInteger(entry.seq) || entry.seq < 1) {
      throw new TypeError("ResumeWireLog.record requires seq >= 1");
    }
    if (typeof entry.wire !== "string") {
      throw new TypeError("ResumeWireLog.record requires wire string");
    }
    const lane = this._laneOf(entry);
    const list = lane ? this._lanes.get(lane) || [] : this._entries;
    const last = list.length ? list[list.length - 1].seq : 0;
    if (entry.seq <= last) {
      throw new XaiopResumeLogError(
        `ResumeWireLog seq must be strictly increasing (got ${entry.seq}, last ${last})`,
        { code: "RESUME_LOG_SEQ", seq: entry.seq },
      );
    }
    const stored = {
      seq: entry.seq,
      wire: entry.wire,
      committed: entry.committed,
      sessionId: entry.sessionId,
      parent: entry.parent || [],
      path: entry.path || [],
      id: entry.id,
    };
    if (lane) {
      list.push(stored);
      this._lanes.set(lane, list);
    } else {
      this._entries.push(stored);
    }
    return this;
  }

  /**
   * Concatenated wire for all phases with seq > fromSeq (resume continue).
   * Each phase is prefixed with `#!xaiop/seq/v1` so peers bind `meta.logSeq`.
   * @param {number} fromSeq
   * @returns {string}
   */
  wiresAfter(fromSeq, identity) {
    return this._joinAfter(fromSeq, true, identity);
  }

  /**
   * Like {@link wiresAfter} but **without** seq stamp frames (tests / raw dump).
   * @param {number} fromSeq
   * @returns {string}
   */
  wiresAfterRaw(fromSeq, identity) {
    return this._joinAfter(fromSeq, false, identity);
  }

  /**
   * @param {number} fromSeq
   * @param {boolean} stamp
   * @returns {string}
   */
  _joinAfter(fromSeq, stamp, identity) {
    const n = Number(fromSeq);
    if (!Number.isInteger(n) || n < 0) {
      throw new TypeError("wiresAfter requires non-negative integer fromSeq");
    }
    const lane = identity ? this._laneOf(identity) : "";
    const list = lane ? this._lanes.get(lane) || [] : this._entries;
    let out = "";
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e.seq > n) out += stamp ? this._stamp(e, identity) : e.wire;
    }
    return out;
  }

  /** @param {any} entry @param {any} [identity] */
  _stamp(entry, identity) {
    const idn = identity || entry;
    const path = idn.path || entry.path || [];
    const id = idn.id || entry.id || "";
    if (!path.length && !id) return stampWireWithLogSeq(entry.seq, entry.wire);
    return (
      encodeSliceFrame({
        op: "seq",
        sessionId: idn.sessionId || entry.sessionId || "",
        id: id || path.join("."),
        seq: entry.seq,
      }) + entry.wire
    );
  }

  /** @param {any} entry */
  _laneOf(entry) {
    if (!entry) return "";
    const path = entry.path || [];
    const parent = entry.parent || [];
    if (!path.length && !parent.length) return "";
    return JSON.stringify({
      sessionId: entry.sessionId || "",
      parent,
      path,
    });
  }

  /**
   * @param {number} seq
   * @returns {{ seq: number, wire: string, committed?: unknown }|null}
   */
  entryAt(seq) {
    const n = Number(seq);
    for (let i = 0; i < this._entries.length; i++) {
      if (this._entries[i].seq === n) return { ...this._entries[i] };
    }
    return null;
  }

  /**
   * Committed snapshot recorded at `seq`, if any.
   * @param {number} seq
   */
  committedAt(seq) {
    const e = this.entryAt(seq);
    return e && "committed" in e ? e.committed : undefined;
  }

  /** @returns {{ seq: number, wire: string, committed?: unknown }[]} */
  toArray() {
    return this._entries.map((e) => ({ ...e }));
  }

  clear() {
    this._entries.length = 0;
    this._lanes.clear();
    return this;
  }
}

/**
 * Overlay a seat cursor on the connection resume object.
 * `seq` stays the control-plane cursor. `logSeq`, `path`, and `epoch` come from the seat.
 * @param {object|null|undefined} base control-host resume state, or null when session is off
 * @param {object|null|undefined} slice seat `getResumeState` result
 * @param {{ inboundSeq?: number, outboundSeq?: number }} [extra]
 */
export function mergeSeatsResumeState(base, slice, extra = {}) {
  if (!slice) return null;
  const seq = base && base.seq != null ? base.seq : 0;
  const out = {
    ...(base || {}),
    ...slice,
    sessionId: slice.sessionId != null ? slice.sessionId : base ? base.sessionId : undefined,
    seq,
    logSeq: slice.logSeq,
    inboundSeq: extra.inboundSeq,
    epoch: slice.epoch != null ? slice.epoch : base && base.epoch != null ? base.epoch : 0,
    path: Array.isArray(slice.path) ? slice.path.slice() : [],
    parent: Array.isArray(slice.parent)
      ? slice.parent.slice()
      : slice.parent == null
        ? null
        : slice.parent,
  };
  if (extra.outboundSeq != null) out.outboundSeq = extra.outboundSeq;
  return out;
}

export class XaiopResumeLogError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, seq?: number }} [detail]
   */
  constructor(message, detail = {}) {
    super(message);
    this.name = "XaiopResumeLogError";
    this.code = detail.code || "RESUME_LOG";
    if (detail.seq !== undefined) this.seq = detail.seq;
  }
}
