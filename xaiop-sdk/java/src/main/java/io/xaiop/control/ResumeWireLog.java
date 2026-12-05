package io.xaiop.control;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Outbound phase wire log for producer-side resume.
 *
 * <p>Faithful port of {@code ResumeWireLog} from the Node.js SDK's {@code resume-log.js}.
 *
 * <p>Seq here is the <b>session-log</b> sequence (one entry per completed logical phase). On {@code
 * resume{ fromSeq }}, replay {@link #wiresAfter(int)} — each entry is prefixed with {@code
 * #!xaiop/seq/v1} so the consumer gets {@code meta.logSeq}.
 */
public final class ResumeWireLog {
  public record Entry(int seq, String wire, Object committed) {}

  private final List<Entry> entries = new ArrayList<>();
  private final Map<String, List<Entry>> lanes = new LinkedHashMap<>();

  public int size() {
    return entries.size();
  }

  /** Highest recorded seq, or 0 if empty. */
  public int highestSeq() {
    if (entries.isEmpty()) return 0;
    return entries.get(entries.size() - 1).seq();
  }

  public ResumeWireLog record(int seq, String wire) {
    return record(seq, wire, ABSENT);
  }

  /**
   * @param committed optional committed JSON; pass {@code null} to store an explicit null snapshot
   */
  public ResumeWireLog record(int seq, String wire, Object committed) {
    if (seq < 1) {
      throw new IllegalArgumentException("ResumeWireLog.record requires seq >= 1");
    }
    if (wire == null) {
      throw new IllegalArgumentException("ResumeWireLog.record requires wire string");
    }
    int last = highestSeq();
    if (seq <= last) {
      throw new XaiopResumeLogError(
          "ResumeWireLog seq must be strictly increasing (got " + seq + ", last " + last + ")",
          "RESUME_LOG_SEQ",
          seq);
    }
    Object stored = committed == ABSENT ? null : committed;
    boolean hasCommitted = committed != ABSENT;
    entries.add(new Entry(seq, wire, hasCommitted ? stored : ABSENT));
    return this;
  }

  /** Record from a map with keys {@code seq}, {@code wire}, optional {@code committed}. */
  public ResumeWireLog record(Map<String, Object> entry) {
    if (entry == null) {
      throw new IllegalArgumentException("ResumeWireLog.record requires seq >= 1");
    }
    if (isLane(entry)) return recordLane(entry);
    Object seqObj = entry.get("seq");
    if (!(seqObj instanceof Number n) || n.intValue() < 1 || n.doubleValue() != n.intValue()) {
      throw new IllegalArgumentException("ResumeWireLog.record requires seq >= 1");
    }
    Object wireObj = entry.get("wire");
    if (!(wireObj instanceof String wire)) {
      throw new IllegalArgumentException("ResumeWireLog.record requires wire string");
    }
    if (entry.containsKey("committed")) {
      return record(n.intValue(), wire, entry.get("committed"));
    }
    return record(n.intValue(), wire);
  }

  /**
   * Concatenated wire for all phases with seq &gt; fromSeq (resume continue). Each phase is
   * prefixed with {@code #!xaiop/seq/v1}.
   */
  public String wiresAfter(int fromSeq) {
    return joinAfter(fromSeq, true, null);
  }

  /** Child slice replay. Stamps {@code #!xaiop/slice/v1} seq, not {@code seq/v1}. */
  public String wiresAfter(int fromSeq, Map<String, Object> identity) {
    return joinAfter(fromSeq, true, identity);
  }

  /** Like {@link #wiresAfter(int)} but without seq stamp frames (tests / raw dump). */
  public String wiresAfterRaw(int fromSeq) {
    return joinAfter(fromSeq, false, null);
  }

  private String joinAfter(int fromSeq, boolean stamp, Map<String, Object> identity) {
    if (fromSeq < 0) {
      throw new IllegalArgumentException("wiresAfter requires non-negative integer fromSeq");
    }
    boolean spine = identity == null || !isLane(identity);
    List<Entry> rows = spine ? entries : lanes.getOrDefault(laneKey(identity), List.of());
    StringBuilder out = new StringBuilder();
    for (Entry e : rows) {
      if (e.seq() > fromSeq) {
        out.append(stamp ? stampEntry(e, identity) : e.wire());
      }
    }
    return out.toString();
  }

  private String stampEntry(Entry e, Map<String, Object> identity) {
    List<String> path = identity == null ? List.of() : strings(identity.get("path"));
    Object id = identity == null ? null : identity.get("id");
    boolean named = id != null && !String.valueOf(id).isEmpty();
    if (path.isEmpty() && !named) return ControlFrames.stampWireWithLogSeq(e.seq(), e.wire());
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("op", "seq");
    body.put("sessionId", identity == null || identity.get("sessionId") == null ? "" : String.valueOf(identity.get("sessionId")));
    body.put("id", named ? String.valueOf(id) : String.join(".", path));
    body.put("seq", e.seq());
    return ControlFrames.encodeSliceFrame(body) + e.wire();
  }

  private ResumeWireLog recordLane(Map<String, Object> entry) {
    Object seqObj = entry.get("seq");
    if (!(seqObj instanceof Number n) || n.intValue() < 1) {
      throw new IllegalArgumentException("ResumeWireLog.record requires seq >= 1");
    }
    Object wireObj = entry.get("wire");
    if (!(wireObj instanceof String wire)) {
      throw new IllegalArgumentException("ResumeWireLog.record requires wire string");
    }
    String key = laneKey(entry);
    List<Entry> rows = lanes.computeIfAbsent(key, k -> new ArrayList<>());
    int last = rows.isEmpty() ? 0 : rows.get(rows.size() - 1).seq();
    if (n.intValue() <= last) {
      throw new XaiopResumeLogError(
          "ResumeWireLog seq must be strictly increasing (got " + n.intValue() + ", last " + last + ")",
          "RESUME_LOG_SEQ",
          n.intValue());
    }
    rows.add(new Entry(n.intValue(), wire, ABSENT));
    return this;
  }

  private static boolean isLane(Map<String, Object> entry) {
    return entry.get("path") instanceof List<?> path && !path.isEmpty()
        || entry.get("parent") instanceof List<?> parent && !parent.isEmpty();
  }

  private static String laneKey(Map<String, Object> entry) {
    return String.valueOf(entry.get("sessionId")) + "|" + strings(entry.get("parent")) + "|" + strings(entry.get("path"));
  }

  private static List<String> strings(Object value) {
    List<String> out = new ArrayList<>();
    if (value instanceof List<?> list) for (Object item : list) out.add(String.valueOf(item));
    return out;
  }

  public Entry entryAt(int seq) {
    for (Entry e : entries) {
      if (e.seq() == seq) {
        Object committed = e.committed() == ABSENT ? null : e.committed();
        boolean has = e.committed() != ABSENT;
        // Return a copy-like entry; committed may be ABSENT → expose via committedAt
        return new Entry(e.seq(), e.wire(), has ? committed : null);
      }
    }
    return null;
  }

  /** Committed snapshot recorded at {@code seq}, or {@code null} if none / missing. */
  public Object committedAt(int seq) {
    for (Entry e : entries) {
      if (e.seq() == seq) {
        return e.committed() == ABSENT ? null : e.committed();
      }
    }
    return null;
  }

  /** Whether an entry at {@code seq} stored a committed field (including explicit null). */
  public boolean hasCommittedAt(int seq) {
    for (Entry e : entries) {
      if (e.seq() == seq) return e.committed() != ABSENT;
    }
    return false;
  }

  public List<Map<String, Object>> toArray() {
    List<Map<String, Object>> out = new ArrayList<>();
    for (Entry e : entries) {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("seq", e.seq());
      m.put("wire", e.wire());
      if (e.committed() != ABSENT) m.put("committed", e.committed());
      out.add(m);
    }
    return out;
  }

  public ResumeWireLog clear() {
    entries.clear();
    lanes.clear();
    return this;
  }

  /**
   * Overlay a seat cursor on the connection resume object. {@code seq} stays the control-plane
   * cursor. {@code logSeq}, {@code path}, and {@code epoch} come from the seat slice.
   *
   * @param includeOutbound when true, {@code outboundSeq} is written even if it is zero
   */
  public static Map<String, Object> mergeSeatsResumeState(
      Map<String, Object> base,
      Map<String, Object> slice,
      int inboundSeq,
      boolean includeOutbound,
      int outboundSeq) {
    if (slice == null) return null;
    Map<String, Object> out = new LinkedHashMap<>();
    if (base != null) out.putAll(base);
    out.putAll(slice);
    out.put("seq", base != null && base.get("seq") != null ? base.get("seq") : 0);
    out.put("logSeq", slice.get("logSeq"));
    out.put("inboundSeq", inboundSeq);
    if (slice.get("sessionId") != null) out.put("sessionId", slice.get("sessionId"));
    if (slice.get("epoch") != null) out.put("epoch", slice.get("epoch"));
    else if (base != null && base.get("epoch") != null) out.put("epoch", base.get("epoch"));
    else out.put("epoch", 0);
    out.put("path", List.copyOf(strings(slice.get("path"))));
    Object parent = slice.get("parent");
    if (parent instanceof List<?>) out.put("parent", List.copyOf(strings(parent)));
    else if (slice.containsKey("parent")) out.put("parent", parent);
    if (includeOutbound) out.put("outboundSeq", outboundSeq);
    return out;
  }

  /** Sentinel: committed field was not provided. */
  private static final Object ABSENT = new Object();
}
