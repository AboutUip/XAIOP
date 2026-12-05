package io.xaiop;

import io.xaiop.control.ControlDispatch;
import io.xaiop.control.ControlFrames;
import io.xaiop.control.ControlIngest;
import io.xaiop.control.ResumeWireLog;
import io.xaiop.stream.AnnotationSpan;
import io.xaiop.stream.DotCheckpointEngine;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

/**
 * Opt-in seats. Protocol stays 0.7.0. {@code seats: false} does not advertise slice/v1. One socket
 * is decided once, then demuxed. Each slice owns one checkpoint engine.
 */
public final class XaiopSession {
  public static final String SEAT_CAPABILITY = ControlFrames.CONTROL_CAPABILITY.SLICE_V1;

  private static final Set<String> OPS =
      Set.of("hello", "seq", "open", "yield", "ack", "resume", "snapshot", "leave", "abort");

  private final boolean seatsEnabled;
  private String mode;
  private final int quantumLines;
  private final int maxHoldLines;
  private final boolean symbolKeys;
  private String sessionId;
  private int epoch;
  private final String role;
  private final Map<String, Rec> byId = new LinkedHashMap<>();
  private final Map<String, Rec> byIdentity = new LinkedHashMap<>();
  private final List<Rec> order = new ArrayList<>();
  private final List<Job> joins = new ArrayList<>();
  private final List<List<String>> mounts = new ArrayList<>();
  private final Map<String, List<Consumer<Map<String, Object>>>> listeners = new LinkedHashMap<>();
  private final DecideGate gate;
  private final Consumer<SeatError> onSeatError;
  private final List<AnnotationSpan.Handler> annotationSpans;
  private final Rec spine;
  private final ControlIngest ingest;
  private String boundId;
  private Integer expectSeq;
  private boolean doubleStamp;
  private boolean seatMode;
  private boolean helloSeen;
  private boolean peerSlice;
  private String held = "";
  private String lineCarry = "";
  private final List<String> spineStack = new ArrayList<>();
  private boolean skipSpineBroadcast;
  private boolean graftsLifted;
  private int socketBudget;
  private int socketBytes;
  private boolean socketHot;
  private Consumer<Map<String, Object>> onSocketBudget;
  private String outbound = "";
  private ResumeWireLog resumeLog;
  private boolean closed;

  public XaiopSession() {
    this(new Options());
  }

  public XaiopSession(Options opts) {
    Options o = opts == null ? new Options() : opts;
    this.seatsEnabled = o.seats;
    this.mode = "split".equals(o.mode) ? "split" : "cross";
    this.quantumLines = o.quantumLines == null ? 32 : o.quantumLines;
    this.maxHoldLines = o.maxHoldLines == null ? 32 : o.maxHoldLines;
    this.symbolKeys = o.symbolKeys;
    this.sessionId = o.sessionId == null || o.sessionId.isEmpty() ? "sess" : o.sessionId;
    this.epoch = o.epoch == null ? 0 : o.epoch;
    this.role = o.role == null ? "duplex" : o.role;
    this.onSeatError = o.onSeatError;
    this.annotationSpans = copyHandlers(o.annotationSpan);
    this.gate = o.onDecide == null ? null : new DecideGate(this.symbolKeys, java.util.List.of(o.onDecide));
    for (String kind : List.of("phase", "state", "enter", "leave", "abort")) {
      listeners.put(kind, new ArrayList<>());
    }
    this.spine = makeEngine(new ArrayList<>(), null);
    order.add(spine);
    ControlDispatch.Handlers handlers = new ControlDispatch.Handlers();
    handlers.onSession = (body, frame) -> onSession(asMap(body));
    if (o.seats) handlers.onSlice = (body, frame) -> onSlice(asMap(body));
    handlers.onSeq = (body, frame) -> doubleStamp = true;
    handlers.onControlError =
        err -> {
          soft(err.getCode() == null ? "CONTROL_ERROR" : err.getCode(), err.getMessage());
          if ("SLICE_FRAME_SPLIT".equals(err.getCode())) abortBound("SLICE_FRAME_SPLIT");
        };
    this.ingest = new ControlIngest(handlers);
  }

  public Seat spine() {
    return spine.api;
  }

  public List<String> capabilities() {
    List<String> caps = new ArrayList<>();
    caps.add(ControlFrames.CONTROL_CAPABILITY.TYPES_V1);
    caps.add(ControlFrames.CONTROL_CAPABILITY.SESSION_V1);
    caps.add(ControlFrames.CONTROL_CAPABILITY.RESUME_V1);
    caps.add(ControlFrames.CONTROL_CAPABILITY.ACK_V1);
    caps.add(ControlFrames.CONTROL_CAPABILITY.SNAPSHOT_V1);
    caps.add(ControlFrames.CONTROL_CAPABILITY.SEQ_V1);
    if (seatsEnabled) caps.add(SEAT_CAPABILITY);
    return caps;
  }

  public String sessionId() {
    return sessionId;
  }

  public Seat openSlice(Map<String, Object> opts) {
    if (closed) throw new SeatError("LANE_CLOSED", "session is closed");
    if (!seatsEnabled) throw new SeatError("SLICE_PEER_CAPABILITY", "seats are off");
    if (helloSeen && !peerSlice) {
      throw new SeatError("SLICE_PEER_CAPABILITY", "peer did not advertise slice/v1");
    }
    Map<String, Object> o = opts == null ? Map.of() : opts;
    if (Boolean.FALSE.equals(o.get("streamProcessing"))) {
      throw new SeatError("SEAT_REQUIRES_STREAM", "seats require stream processing");
    }
    List<String> path = pathOf(o.get("path"));
    List<String> parent = o.get("parent") == null ? new ArrayList<>() : pathOf(o.get("parent"));
    String sliceRole = o.get("role") == null ? "producer" : String.valueOf(o.get("role"));
    if (!path.isEmpty() && !"producer".equals(sliceRole) && !"consumer".equals(sliceRole)) {
      throw new SeatError("SLICE_ROLE_INVALID", "child role must be producer or consumer");
    }
    if (Boolean.TRUE.equals(o.get("mount"))) {
      if (conflicts(path, parent) || mountConflicts(path)) {
        throw new SeatError("SEAT_PATH_CONFLICT", "mount overlaps a live path");
      }
      mounts.add(new ArrayList<>(path));
      return null;
    }
    if (conflicts(path, parent) || mountConflicts(path)) {
      throw new SeatError("SEAT_PATH_CONFLICT", "path overlaps a live slice");
    }
    if (cycle(path, parent)) throw new SeatError("SLICE_PARENT_CYCLE", "parent chain must reach the spine");
    String id = o.get("id") == null ? "s" + (byId.size() + 1) : String.valueOf(o.get("id"));
    Meta sliceMeta =
        meta(
            id,
            parent,
            sliceRole,
            "array".equals(o.get("root")) ? "array" : "object",
            o.get("endpointToken") == null ? "tok-" + id : String.valueOf(o.get("endpointToken")),
            "split".equals(o.get("mode")) ? "split" : mode,
            o.get("quantumLines") == null ? quantumLines : asInt(o.get("quantumLines")),
            Boolean.TRUE.equals(o.get("mount")),
            false);
    sliceMeta.annotationSpan = normalizeHandlers(o.get("annotationSpan"));
    Rec rec = makeEngine(path, sliceMeta);
    rec.state = "partial";
    rec.reason = "hello";
    rec.transport = "up";
    emit(rec, "enter");
    emit(rec, "state");
    return rec.api;
  }

  public Seat seat(List<String> path) {
    return seat(path, List.of());
  }

  public Seat seat(List<String> path, List<String> parent) {
    Rec rec = byIdentity.get(identityKey(parent == null ? List.of() : parent, path));
    return rec == null ? null : rec.api;
  }

  public XaiopSession socketBudget(int n) {
    socketBudget = n > 0 ? n : 0;
    return this;
  }

  public XaiopSession onSocketBudget(Consumer<Map<String, Object>> fn) {
    onSocketBudget = fn;
    return this;
  }

  private void noteSocketBudget(int n) {
    if (!seatsEnabled || !"cross".equals(mode) || socketBudget <= 0 || n <= 0) return;
    socketBytes += n;
    if (socketBytes >= socketBudget) {
      if (!socketHot) {
        socketHot = true;
        if (onSocketBudget != null) {
          Map<String, Object> stats = new LinkedHashMap<>();
          stats.put("length", socketBytes);
          stats.put("limit", socketBudget);
          onSocketBudget.accept(stats);
        }
      }
    } else {
      socketHot = false;
    }
  }

  public void ingest(String text) {
    if (closed) throw new SeatError("LANE_CLOSED", "session is closed");
    noteSocketBudget(text == null ? 0 : text.length());
    if (gate != null) text = gate.push(text);
    ingest.pushInterleaved(text == null ? "" : text, wire -> {
      if (seatsEnabled && !helloSeen) {
        held += wire;
        return;
      }
      feedDocument(wire, seatMode);
    });
    if (seatsEnabled && helloSeen && !held.isEmpty()) {
      String pending = held;
      held = "";
      feedDocument(pending, peerSlice ? seatMode : false);
    }
  }

  public void finish() {
    feedDocument(ingest.flush(), seatMode);
    for (Rec rec : order) {
      if (!openTail(rec.engine.buffer())) continue;
      if (rec.hasSpan) snapGrafts(rec);
      rec.engine.finish();
      rec.logSeq += 1;
      rec.phaseOpen = false;
      rec.emptyPhase = false;
      afterPhase(rec);
    }
  }

  public Join join(Map<String, Object> spec) {
    int cut = spec == null || spec.get("logSeq") == null ? 1 : intOrInvalid(spec.get("logSeq"));
    if (cut < 1) throw new SeatError("JOIN_CUT_INVALID", "join logSeq must be an integer >= 1");
    Job job = new Job();
    job.paths = new ArrayList<>();
    Object paths = spec == null ? null : spec.get("paths");
    if (paths instanceof List<?> list) {
      for (Object p : list) job.paths.add(pathOf(p));
    }
    job.cut = cut;
    job.requirePresent = spec != null && Boolean.TRUE.equals(spec.get("requirePresent"));
    job.status = "pending";
    if (job.requirePresent) {
      for (List<String> path : job.paths) {
        if (find(path, List.of()) == null) {
          job.status = "failed";
          job.code = "JOIN_SEAT_ABSENT";
          return job.api();
        }
      }
    }
    joins.add(job);
    pumpJoins();
    return job.api();
  }

  public Map<String, Object> parallel(Map<String, Object> spec) {
    List<List<String>> paths = new ArrayList<>();
    Object raw = spec == null ? null : spec.get("paths");
    if (raw instanceof List<?> list) {
      for (Object p : list) paths.add(pathOf(p));
    }
    String sliceRole = spec == null || spec.get("role") == null ? "consumer" : String.valueOf(spec.get("role"));
    List<Seat> seats = new ArrayList<>();
    for (List<String> path : paths) {
      Map<String, Object> open = new LinkedHashMap<>();
      open.put("path", path);
      open.put("role", sliceRole);
      if (spec != null && spec.get("mode") != null) open.put("mode", spec.get("mode"));
      if (spec != null && spec.get("quantumLines") != null) open.put("quantumLines", spec.get("quantumLines"));
      seats.add(openSlice(open));
    }
    if ("producer".equals(sliceRole) && (spec == null || !Boolean.FALSE.equals(spec.get("announce")))) {
      Map<String, Object> placeholder = new LinkedHashMap<>();
      for (List<String> path : paths) plant(placeholder, path, new LinkedHashMap<String, Object>());
      spine.api.writePhase(placeholder);
    }
    Map<String, Object> handle = new LinkedHashMap<>();
    handle.put("seats", seats);
    return handle;
  }

  public Runnable subscribe(Map<String, Object> spec, Consumer<Map<String, Object>> handler) {
    List<List<String>> paths = new ArrayList<>();
    Object raw = spec == null ? null : spec.get("paths");
    if (raw instanceof List<?> list) {
      for (Object p : list) paths.add(pathOf(p));
    }
    boolean provisional = spec != null && Boolean.TRUE.equals(spec.get("provisional"));
    Consumer<Map<String, Object>> fn =
        ev -> {
          String type = String.valueOf(ev.get("type"));
          if (!"enter".equals(type) && !"write".equals(type) && !"leave".equals(type)) return;
          if (!provisional && Boolean.TRUE.equals(ev.get("provisional"))) return;
          List<String> evPath = pathOf(ev.get("path"));
          boolean hit = false;
          for (List<String> p : paths) {
            if (isPrefix(p, evPath) || pathKey(p).equals(pathKey(evPath))) hit = true;
          }
          if (hit) handler.accept(ev);
        };
    listeners.get("enter").add(fn);
    listeners.get("phase").add(ev -> {
      Map<String, Object> copy = new LinkedHashMap<>(ev);
      copy.put("type", "write");
      fn.accept(copy);
    });
    listeners.get("leave").add(fn);
    listeners.get("abort").add(ev -> {
      Map<String, Object> copy = new LinkedHashMap<>(ev);
      copy.put("type", "leave");
      fn.accept(copy);
    });
    return () -> {
      for (String key : List.of("enter", "phase", "leave", "abort")) {
        listeners.get(key).removeIf(c -> c == fn);
      }
    };
  }

  public XaiopSession lanes(Map<String, Object> opts) {
    if (helloSeen && opts != null && opts.get("mode") != null && !opts.get("mode").equals(mode)) {
      throw new SeatError("LANE_MODE_LOCKED", "lane mode is locked");
    }
    if (opts != null && ("split".equals(opts.get("mode")) || "cross".equals(opts.get("mode")))) {
      mode = String.valueOf(opts.get("mode"));
    }
    return this;
  }

  @SuppressWarnings("unchecked")
  public Object value() {
    Object spineLive = spine.engine.liveValue();
    Object base;
    if (spineLive instanceof Map<?, ?>) base = spineLive;
    else if (spine.engine.snapshot() instanceof Map<?, ?>) base = spine.engine.snapshot();
    else base = new LinkedHashMap<String, Object>();
    Object out = base;
    for (Rec rec : order) {
      if (rec == spine || !rec.attached || rec.projection) continue;
      if (spine.watches != null && !spine.watches.isEmpty() && !watchCovers(spine.watches, rec.path)) {
        if (out == base && base instanceof Map<?, ?> live) {
          out = new LinkedHashMap<String, Object>();
          for (Map.Entry<?, ?> e : live.entrySet()) {
            ((Map<String, Object>) out).put(String.valueOf(e.getKey()), e.getValue());
          }
        }
        if (rec.path.size() == 1 && out instanceof Map<?, ?> map) {
          ((Map<String, Object>) map).remove(rec.path.get(0));
        }
        continue;
      }
      if (rec.adopted != null && dig(base, rec.path) == rec.adopted) continue;
      Object child = rec.engine.liveValue();
      if (!(child instanceof Map<?, ?>) && !(child instanceof List<?>)) continue;
      if (rec.shellKeys != null && base instanceof Map<?, ?> live && out == base) {
        out = new LinkedHashMap<String, Object>();
        for (Map.Entry<?, ?> e : live.entrySet()) {
          ((Map<String, Object>) out).put(String.valueOf(e.getKey()), e.getValue());
        }
      }
      if (rec.shellKeys != null && out instanceof Map<?, ?> map) {
        Map<String, Object> merged = new LinkedHashMap<>(rec.shellKeys);
        if (child instanceof Map<?, ?> childMap) {
          for (Map.Entry<?, ?> e : childMap.entrySet()) merged.put(String.valueOf(e.getKey()), e.getValue());
        }
        plant((Map<String, Object>) map, rec.path, merged);
      } else if (out instanceof Map<?, ?> map) {
        plant((Map<String, Object>) map, rec.path, child);
      }
    }
    if (spine.watches != null && !spine.watches.isEmpty()) return filterWatched(out, spine.watches);
    return out;
  }

  public void close() {
    closed = true;
    for (Job job : joins) {
      if ("pending".equals(job.status)) {
        job.status = "failed";
        job.code = "JOIN_SESSION_CLOSED";
      }
    }
  }

  /** The cross socket went down. Split seats stay up. State and latched joins stay. */
  public void transportDown() {
    markTransport(null, "down");
  }

  public void transportDown(String id) {
    markTransport(id, "down");
  }

  public void transportUp() {
    markTransport(null, "up");
  }

  private void markTransport(String id, String transport) {
    if (id != null) {
      Rec rec = byId.get(id);
      if (rec != null) rec.transport = transport;
      return;
    }
    for (Rec rec : order) if (!"split".equals(rec.mode)) rec.transport = transport;
  }

  public String takeOutbound() {
    schedule();
    String out = outbound;
    outbound = "";
    return out;
  }

  public String helloFrame() {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("sessionId", sessionId);
    body.put("role", role);
    body.put("capabilities", capabilities());
    body.put("epoch", epoch);
    return ControlFrames.encodeSessionFrame(body);
  }

  public Map<String, Object> getResumeState() {
    return resumeState(spine);
  }

  public Map<String, Object> getResumeState(List<String> path, List<String> parent) {
    Rec rec = find(path == null ? List.of() : path, parent == null ? List.of() : parent);
    return rec == null ? null : resumeState(rec);
  }

  private Map<String, Object> resumeState(Rec rec) {
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("sessionId", sessionId);
    out.put("parent", rec.parent.isEmpty() ? null : List.copyOf(rec.parent));
    out.put("path", List.copyOf(rec.path));
    out.put("logSeq", rec.logSeq);
    out.put("epoch", rec.epoch);
    return out;
  }

  public XaiopSession setResumeLog(ResumeWireLog log) {
    this.resumeLog = log;
    return this;
  }

  public String resumeWire(int fromSeq) {
    return resumeWire(fromSeq, null, null);
  }

  public String resumeWire(int fromSeq, List<String> path, List<String> parent) {
    Rec rec = path == null ? spine : find(path, parent == null ? List.of() : parent);
    if (rec == null) return "";
    Map<String, Object> idn = new LinkedHashMap<>();
    idn.put("sessionId", sessionId);
    idn.put("parent", rec.parent);
    idn.put("path", rec.path);
    idn.put("id", rec.id);
    String out = resumeLog == null ? "" : resumeLog.wiresAfter(fromSeq, idn);
    if (rec.phaseSending && rec.openWire != null && !rec.openWire.isEmpty() && rec.outSeq > fromSeq) {
      StringBuilder rest = new StringBuilder();
      int take = 0;
      for (int i = rec.qAt; i < rec.queue.size(); i++) {
        String line = rec.queue.get(i);
        rest.append(line).append('\n');
        take++;
        if (".".equals(line)) break;
      }
      String wire = rec.openWire + rest;
      Map<String, Object> seq = new LinkedHashMap<>();
      seq.put("op", "seq");
      seq.put("sessionId", sessionId);
      seq.put("id", rec.id);
      seq.put("seq", rec.outSeq);
      out += ControlFrames.encodeSliceFrame(seq) + wire;
      if (take > 0) rec.queue.subList(rec.qAt, rec.qAt + take).clear();
      if (wire.endsWith(".\n")) {
        rec.openWire = wire;
        rec.logSeq = rec.outSeq;
        rec.phaseSending = false;
        recordClosed(rec);
      } else {
        rec.openWire = wire;
      }
    }
    return out;
  }

  private void recordClosed(Rec rec) {
    String wire = rec.openWire == null ? "" : rec.openWire;
    rec.openWire = "";
    if (resumeLog == null || wire.isEmpty()) return;
    Map<String, Object> entry = new LinkedHashMap<>();
    entry.put("seq", rec.logSeq);
    entry.put("wire", wire);
    entry.put("sessionId", sessionId);
    entry.put("parent", rec.parent);
    entry.put("path", rec.path);
    entry.put("id", rec.id);
    resumeLog.record(entry);
  }

  private Rec makeEngine(List<String> path, Meta meta) {
    Rec rec = new Rec();
    rec.id = meta == null ? (path.isEmpty() ? "spine" : "") : meta.id;
    rec.path = new ArrayList<>(path);
    rec.parent = meta == null || meta.parent == null ? new ArrayList<>() : new ArrayList<>(meta.parent);
    rec.role = meta == null ? "duplex" : meta.role;
    rec.root = meta == null ? "object" : meta.root;
    rec.token = meta == null ? "" : meta.token;
    rec.mode = meta == null ? "cross" : meta.mode;
    rec.quantumLines = meta == null ? 32 : meta.quantumLines;
    rec.mount = meta != null && meta.mount;
    rec.projection = meta != null && meta.projection;
    rec.state = path.isEmpty() ? "partial" : "absent";
    rec.reason = path.isEmpty() ? "hello" : "";
    rec.attached = path.isEmpty();
    rec.transport = "up";
    rec.epoch = epoch;
    List<AnnotationSpan.Handler> handlers = new ArrayList<>();
    if (meta == null || !meta.projection) {
      handlers.addAll(annotationSpans);
      if (meta != null && meta.annotationSpan != null) handlers.addAll(meta.annotationSpan);
    }
    rec.hasSpan = !handlers.isEmpty();
    final List<AnnotationSpan.Handler> spanHandlers = List.copyOf(handlers);
    DotCheckpointEngine.Options options =
        DotCheckpointEngine.Options.builder()
            .symbolKeys(symbolKeys)
            .onChunkWithMeta(
                (diff, chunkMeta) -> {
                  if (chunkMeta == null || chunkMeta.typeCheckEscapePaths == null) rec.lastEscapes = List.of();
                  else rec.lastEscapes = List.copyOf(chunkMeta.typeCheckEscapePaths);
                });
    if (rec.hasSpan) {
      options.annotationSpan(
          (ann, view) -> {
            Object result = AnnotationSpan.KEEP;
            for (AnnotationSpan.Handler fn : spanHandlers) {
              if (fn == null) continue;
              Object ret = fn.apply(ann, view);
              if (ret == null) {
                result = null;
                break;
              }
              if (ret != AnnotationSpan.KEEP) {
                result = ret;
                break;
              }
            }
            rec.spanCalls.add(new SpanCall(result, view));
            return result;
          });
    }
    rec.engine = new DotCheckpointEngine(options);
    rec.api = new Seat(rec);
    if (rec.id != null && !rec.id.isEmpty()) byId.put(rec.id, rec);
    byIdentity.put(identityKey(rec.parent, rec.path), rec);
    if (!path.isEmpty()) order.add(rec);
    return rec;
  }

  private void onSession(Map<String, Object> body) {
    helloSeen = true;
    peerSlice = false;
    Object caps = body.get("capabilities");
    if (caps instanceof List<?> list) {
      for (Object cap : list) {
        if (SEAT_CAPABILITY.equals(cap)) peerSlice = true;
      }
    }
    seatMode = seatsEnabled && peerSlice;
    if (body.get("sessionId") instanceof String id && !id.isEmpty()) sessionId = id;
    Integer ep = asInt(body.get("epoch"));
    if (ep != null) epoch = ep;
  }

  private void onSlice(Map<String, Object> body) {
    Object opObj = body.get("op");
    if (!(opObj instanceof String op) || op.isEmpty()) {
      soft("SLICE_PAYLOAD", "slice frame requires op");
      return;
    }
    if (!OPS.contains(op)) {
      soft("SLICE_UNKNOWN_OP", "unknown slice op " + op);
      return;
    }
    if (!helloSeen) {
      soft("SLICE_NO_SESSION", "slice frame before session hello");
      return;
    }
    switch (op) {
      case "hello" -> helloSlice(body);
      case "seq" -> seqSlice(body);
      case "open" -> boundId = body.get("id") == null ? null : String.valueOf(body.get("id"));
      case "yield" -> boundId = null;
      case "leave" -> leaveId(str(body.get("id")));
      case "abort" -> abortId(str(body.get("id")), body.get("code") == null ? null : String.valueOf(body.get("code")));
      case "ack" -> ack(body);
      case "resume" -> resume(body);
      case "snapshot" -> snapshot(body);
      default -> {}
    }
  }

  private void helloSlice(Map<String, Object> body) {
    List<String> path = pathOf(body.get("path"));
    List<String> parent = body.get("parent") == null ? new ArrayList<>() : pathOf(body.get("parent"));
    Integer ep = asInt(body.get("epoch"));
    if (str(body.get("id")).isEmpty()
        || str(body.get("sessionId")).isEmpty()
        || str(body.get("role")).isEmpty()
        || ep == null) {
      soft("SLICE_PAYLOAD", "hello is missing fields");
      return;
    }
    if (path.isEmpty()) {
      spine.id = str(body.get("id"));
      if (body.get("endpointToken") != null) spine.token = String.valueOf(body.get("endpointToken"));
      spine.role = str(body.get("role"));
      byId.put(spine.id, spine);
      spine.state = "partial";
      spine.reason = "hello";
      emit(spine, "enter");
      emit(spine, "state");
      return;
    }
    String sliceRole = str(body.get("role"));
    if (!"producer".equals(sliceRole) && !"consumer".equals(sliceRole)) {
      soft("SLICE_ROLE_INVALID", "bad role");
      return;
    }
    if (ep < epoch) {
      soft("SLICE_EPOCH_STALE", "stale epoch");
      return;
    }
    Rec existing = byId.get(str(body.get("id")));
    if (existing == null) existing = find(path, parent);
    if (existing != null && existing != spine) {
      if (!"absent".equals(existing.state)) {
        if (ep > existing.epoch) {
          soft("SLICE_HELLO_CONFLICT", "epoch bump requires leave or abort");
          return;
        }
        boolean tokenClash =
            !existing.token.isEmpty()
                && body.get("endpointToken") != null
                && !existing.token.equals(String.valueOf(body.get("endpointToken")));
        if (!pathKey(existing.path).equals(pathKey(path))
            || !pathKey(existing.parent).equals(pathKey(parent))
            || tokenClash) {
          soft(tokenClash ? "SLICE_DUAL_WRITER" : "SLICE_HELLO_CONFLICT", "hello conflicts with a live slice");
          return;
        }
        return;
      }
      if (ep > existing.epoch) {
        existing.logSeq = 0;
        existing.epoch = ep;
      }
      existing.state = "partial";
      existing.reason = "hello";
      if (body.get("endpointToken") != null) existing.token = String.valueOf(body.get("endpointToken"));
      emit(existing, "enter");
      emit(existing, "state");
      return;
    }
    if (conflicts(path, parent)) {
      soft("SEAT_PATH_CONFLICT", "path overlaps");
      return;
    }
    if (cycle(path, parent)) {
      soft("SLICE_PARENT_CYCLE", "parent chain must reach the spine");
      return;
    }
    Rec rec =
        makeEngine(
            path,
            meta(
                str(body.get("id")),
                parent,
                sliceRole,
                "array".equals(body.get("root")) ? "array" : "object",
                body.get("endpointToken") == null ? "" : String.valueOf(body.get("endpointToken")),
                mode,
                quantumLines,
                false,
                false));
    rec.state = "partial";
    rec.parentAbsent = !parent.isEmpty() && seatByPath(parent) == null;
    rec.reason = rec.parentAbsent ? "parent-absent" : "hello";
    rec.epoch = ep;
    emit(rec, "enter");
    emit(rec, "state");
    releaseChildren(path);
  }

  private void releaseChildren(List<String> path) {
    Rec parentRec = seatByPath(path);
    if (parentRec == null || "absent".equals(parentRec.state)) return;
    for (Rec rec : order) {
      if (!rec.parentAbsent || !pathKey(rec.parent).equals(pathKey(path))) continue;
      if (cycle(rec.path, rec.parent)) continue;
      rec.parentAbsent = false;
      rec.reason = "hello";
      rec.state = "partial";
      emit(rec, "state");
      refreshOne(rec);
    }
  }

  private void seqSlice(Map<String, Object> body) {
    Rec rec = byId.get(str(body.get("id")));
    if (rec == null) {
      soft("SLICE_NOT_FOUND", "seq for unknown slice");
      return;
    }
    Integer n = asInt(body.get("seq"));
    if (n == null || n < 1) {
      soft("SLICE_PAYLOAD", "bad seq");
      return;
    }
    if (doubleStamp) {
      doubleStamp = false;
      soft("SLICE_SEQ_DOUBLE", "seq stamped twice");
    }
    if (n != rec.logSeq + 1 && !(rec.logSeq == 0 && n == 1)) {
      soft("SLICE_SEQ_GAP", "slice seq gap");
      return;
    }
    boundId = str(body.get("id"));
    expectSeq = n;
    rec.phaseOpen = true;
    if ("steady".equals(rec.state)) {
      rec.state = "partial";
      rec.reason = "phase-open";
      emit(rec, "state");
    }
  }

  private static boolean paddedHash(String line) {
    if (line == null || line.isEmpty()) return false;
    char head = line.charAt(0);
    if (head != ' ' && head != '\t') return false;
    String trimmed = line.stripLeading();
    return trimmed.startsWith("#") && !trimmed.startsWith("#!");
  }

  private void feedDocument(String wire, boolean seated) {
    List<String> lines = completeLines(wire);
    for (String line : lines) {
      if (seated && boundId == null) {
        soft("SLICE_UNBOUND_LINE", "document line without a slice binding");
        continue;
      }
      Rec rec = seated ? byId.get(boundId) : spine;
      if (rec == null) continue;
      if (rec.path.isEmpty() && skipSpineBroadcast) {
        if (!".".equals(line)) continue;
        skipSpineBroadcast = false;
        closePhase(rec);
        continue;
      }
      if (rec.path.isEmpty() && line.startsWith("!") && line.length() > 1) {
        String action = broadcastAction(line.substring(1));
        if ("skip".equals(action)) {
          skipSpineBroadcast = true;
          continue;
        }
        if ("lift".equals(action)) liftGrafts();
      }
      if (rec.path.isEmpty() && blocksSpine(line)) continue;
      if (seatsEnabled && paddedHash(line)) continue;
      if (".".equals(line) && rec.hasSpan) snapGrafts(rec);
      rec.engine.push(line + "\n");
      if (".".equals(line)) closePhase(rec);
    }
  }

  private void closePhase(Rec rec) {
    if (graftsLifted) restoreGrafts();
    if (expectSeq != null) rec.logSeq = expectSeq;
    else rec.logSeq += 1;
    rec.phaseOpen = false;
    boolean empty = true;
    for (String line : lastPhaseLines(rec.engine.buffer())) {
      if (!line.isEmpty()) {
        empty = false;
        break;
      }
    }
    rec.emptyPhase = empty;
    afterPhase(rec);
    boundId = null;
    expectSeq = null;
  }

  private boolean hitsSeat(List<String> path) {
    String key = pathKey(path);
    for (Rec rec : order) {
      if (rec == spine || !rec.attached || rec.projection || rec.path.isEmpty()) continue;
      if (pathKey(rec.path).equals(key) || (isPrefix(rec.path, path) && rec.path.size() < path.size())) return true;
    }
    return false;
  }

  private boolean blocksSpine(String line) {
    boolean enterNamed = line.startsWith(">") && line.length() > 1 && !(line.endsWith("-") && line.length() > 2);
    if (line.startsWith("@") || line.startsWith("=")) {
      if (hitsSeat(wireSegments(line.substring(1)))) {
        soft("SEAT_SPINE_INTRUSION", "spine write entered a seat");
        return true;
      }
    } else if (enterNamed) {
      List<String> next = new ArrayList<>(spineStack);
      next.add(line.substring(1));
      if (hitsSeat(next)) {
        soft("SEAT_SPINE_INTRUSION", "spine write entered a seat");
        return true;
      }
    } else if (hitsSeat(spineStack) && !".".equals(line) && !"<".equals(line) && !line.startsWith("<") && !line.startsWith("&")) {
      soft("SEAT_SPINE_INTRUSION", "spine write entered a seat");
      return true;
    }
    moveSpineCursor(line);
    return false;
  }

  private void moveSpineCursor(String line) {
    if (".".equals(line)) {
      spineStack.clear();
      return;
    }
    if (">".equals(line) || "-".equals(line)) {
      spineStack.add("");
      return;
    }
    if (line.startsWith(">") && line.endsWith("-") && line.length() > 2) {
      spineStack.add(line.substring(1, line.length() - 1));
      return;
    }
    if (line.startsWith(">") && line.length() > 1) {
      spineStack.add(line.substring(1));
      return;
    }
    if ("<".equals(line)) {
      if (!spineStack.isEmpty()) spineStack.remove(spineStack.size() - 1);
      return;
    }
    if (line.startsWith("<")) {
      String name = line.substring(1);
      while (!spineStack.isEmpty() && !name.equals(spineStack.get(spineStack.size() - 1))) {
        spineStack.remove(spineStack.size() - 1);
      }
      if (!spineStack.isEmpty()) spineStack.remove(spineStack.size() - 1);
      return;
    }
    if (line.startsWith("=") || line.startsWith("@")) {
      spineStack.clear();
      spineStack.addAll(wireSegments(line.substring(1)));
    }
  }

  private static List<String> wireSegments(String text) {
    List<String> out = new ArrayList<>();
    if (text == null || text.isEmpty()) return out;
    for (String seg : text.split(">", -1)) if (!seg.isEmpty()) out.add(seg);
    return out;
  }

  private static void queueWrite(Rec rec, String text) {
    String src = (rec.writeCarry == null ? "" : rec.writeCarry) + (text == null ? "" : text);
    rec.writeCarry = "";
    if (src.endsWith("\r") && !src.endsWith("\r\n")) {
      int nl = src.lastIndexOf('\n');
      int cr = src.lastIndexOf('\r', Math.max(0, src.length() - 2));
      int cut = Math.max(nl, cr);
      if (cut < 0) {
        rec.writeCarry = src;
        return;
      }
      rec.writeCarry = src.substring(cut + 1);
      src = src.substring(0, cut + 1);
    }
    if (!src.isEmpty() && !src.endsWith("\n")) {
      int cut = Math.max(src.lastIndexOf('\n'), src.lastIndexOf('\r'));
      if (cut < 0) {
        rec.writeCarry = src;
        return;
      }
      rec.writeCarry = src.substring(cut + 1);
      src = src.substring(0, cut + 1);
    }
    if (src.isEmpty()) return;
    for (String line : src.split("\\r\\n|\\n|\\r", -1)) {
      if (!line.isEmpty()) rec.queue.add(line);
    }
  }

  private static boolean openTail(String text) {
    String[] lines = text.split("\\r\\n|\\n|\\r", -1);
    int end = lines.length;
    while (end > 0 && lines[end - 1].isEmpty()) end--;
    if (end == 0 || ".".equals(lines[end - 1])) return false;
    for (int i = 0; i < end; i++) if (!lines[i].isEmpty()) return true;
    return false;
  }

  @SuppressWarnings("unchecked")
  private static void copyInto(Object dst, Object src) {
    if (dst == src || dst == null || src == null) return;
    if (dst instanceof List<?> && src instanceof List<?>) {
      List<Object> list = (List<Object>) dst;
      list.clear();
      list.addAll((List<Object>) src);
      return;
    }
    if (dst instanceof Map<?, ?> && src instanceof Map<?, ?>) {
      Map<String, Object> into = (Map<String, Object>) dst;
      Map<?, ?> from = (Map<?, ?>) src;
      into.keySet().retainAll(from.keySet());
      for (Map.Entry<?, ?> e : from.entrySet()) into.put(String.valueOf(e.getKey()), e.getValue());
    }
  }

  private String broadcastAction(String pathText) {
    List<String> segments = wireSegments(pathText);
    if (segments.isEmpty()) return "plain";
    List<List<Object>> hits = new ArrayList<>();
    fragmentHits(spine.engine.liveValue(), segments, new ArrayList<>(), hits);
    int inside = 0;
    int outside = 0;
    for (List<Object> hit : hits) {
      if (hitInsideSeat(hit)) inside++;
      else outside++;
    }
    if (inside == 0) return "plain";
    if (outside == 0) return "skip";
    return "lift";
  }

  private boolean hitInsideSeat(List<Object> path) {
    for (Rec rec : order) {
      if (rec == spine || !rec.attached || rec.projection || rec.path.isEmpty()) continue;
      if (rec.path.size() > path.size()) continue;
      boolean prefix = true;
      for (int i = 0; i < rec.path.size(); i++) {
        if (!rec.path.get(i).equals(String.valueOf(path.get(i)))) {
          prefix = false;
          break;
        }
      }
      if (prefix) return true;
    }
    return false;
  }

  @SuppressWarnings("unchecked")
  private void liftGrafts() {
    Object spineVal = spine.engine.liveValue();
    if (!(spineVal instanceof Map<?, ?>)) return;
    for (Rec rec : order) {
      if (rec == spine || !rec.attached || rec.projection || rec.path.isEmpty()) continue;
      Object node = dig(spineVal, rec.path);
      if (node == null) continue;
      rec.held = node;
      plant((Map<String, Object>) spineVal, rec.path, "array".equals(rec.root) ? new ArrayList<>() : new LinkedHashMap<>());
      rec.lifted = true;
      graftsLifted = true;
    }
  }

  @SuppressWarnings("unchecked")
  private void restoreGrafts() {
    Object spineVal = spine.engine.liveValue();
    for (Rec rec : order) {
      if (!rec.lifted) continue;
      if (spineVal instanceof Map<?, ?> && (rec.held instanceof Map<?, ?> || rec.held instanceof List<?>)) {
        plant((Map<String, Object>) spineVal, rec.path, rec.held);
      }
      rec.lifted = false;
      rec.held = null;
    }
    graftsLifted = false;
  }

  @SuppressWarnings("unchecked")
  private static void fragmentHits(Object node, List<String> segments, List<Object> prefix, List<List<Object>> out) {
    if (segments.isEmpty() || node == null) return;
    if (node instanceof List<?> list) {
      for (int i = 0; i < list.size(); i++) {
        List<Object> next = new ArrayList<>(prefix);
        next.add(i);
        fragmentHits(list.get(i), segments, next, out);
      }
      return;
    }
    if (!(node instanceof Map<?, ?> map)) return;
    Object cur = node;
    boolean ok = true;
    for (String seg : segments) {
      if (!(cur instanceof Map<?, ?> m) || !m.containsKey(seg)) {
        ok = false;
        break;
      }
      cur = m.get(seg);
    }
    if (ok) {
      List<Object> hit = new ArrayList<>(prefix);
      hit.addAll(segments);
      out.add(hit);
    }
    for (Map.Entry<?, ?> e : map.entrySet()) {
      List<Object> next = new ArrayList<>(prefix);
      next.add(String.valueOf(e.getKey()));
      fragmentHits(e.getValue(), segments, next, out);
    }
  }

    private void afterPhase(Rec rec) {
      rec.phaseEvents += 1;
    applySpanGraftPolicy(rec);
    if (rec.path.isEmpty()) refreshGrafts();
    else refreshOne(rec);
    if (rec.attached && !rec.phaseOpen) {
      rec.state = "steady";
      rec.reason = "phase-closed";
    }
    emit(rec, "phase");
    emit(rec, "state");
    noteProjections(rec);
    pumpJoins();
    rec.spanCalls.clear();
  }

  private void refreshGrafts() {
    for (Rec rec : order) {
      if (rec == spine || rec.projection) continue;
      refreshOne(rec);
    }
  }

  @SuppressWarnings("unchecked")
  private void refreshOne(Rec rec) {
    if (rec.parentAbsent) {
      rec.attached = false;
      rec.state = "partial";
      rec.reason = "parent-absent";
      return;
    }
    Object spineVal = spine.engine.liveValue();
    if (spineVal == null) spineVal = spine.engine.snapshot();
    Object node = dig(spineVal, rec.path);
    boolean wantArray = "array".equals(rec.root);
    boolean ok = wantArray ? node instanceof List<?> : node instanceof Map<?, ?> && !(node instanceof List<?>);
    if (!ok) {
      if (node != null) {
        rec.attached = false;
        rec.state = "partial";
        rec.reason = "root-mismatch";
        soft("SEAT_ROOT_MISMATCH", "root kind does not match");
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
    boolean wasAttached = rec.attached;
    Object child = rec.engine.liveValue();
    boolean emptyAdopt =
        child != node
            && ((wantArray && node instanceof List<?> list && list.isEmpty() && child instanceof List<?>)
                || (!wantArray && node instanceof Map<?, ?> shell && child instanceof Map<?, ?> && shell.isEmpty()));
    boolean plainShell =
        !wasAttached
            && !emptyAdopt
            && child instanceof Map<?, ?>
            && node instanceof Map<?, ?>
            && !((Map<?, ?>) node).isEmpty();
    if (rec.adopted == node && (child instanceof Map<?, ?> || child instanceof List<?>)) {
      copyInto(rec.adopted, child);
    } else if (emptyAdopt) {
      if (spineVal instanceof Map<?, ?> map) plant((Map<String, Object>) map, rec.path, child);
      rec.adopted = child;
      rec.shellNode = null;
      rec.shellKeys = null;
    } else if (plainShell) {
      rec.shellNode = node;
      rec.shellKeys = new LinkedHashMap<>();
      for (Map.Entry<?, ?> e : ((Map<?, ?>) node).entrySet()) {
        rec.shellKeys.put(String.valueOf(e.getKey()), e.getValue());
      }
    } else if (wasAttached && (child instanceof Map<?, ?> || child instanceof List<?>) && child != node && node != rec.shellNode) {
      soft("SEAT_SPAN_COVERS_GRAFT", "span did not replace an attached graft");
      if (spineVal instanceof Map<?, ?> map) plant((Map<String, Object>) map, rec.path, child);
      rec.shellNode = null;
      rec.shellKeys = null;
      rec.adopted = null;
    } else if (rec.shellNode == null && (child instanceof Map<?, ?> || child instanceof List<?>) && spineVal instanceof Map<?, ?> map) {
      plant((Map<String, Object>) map, rec.path, child);
      rec.adopted = null;
    }
    rec.attached = true;
    if (!rec.phaseOpen && rec.logSeq > 0 && !"steady".equals(rec.state)) {
      rec.state = "steady";
      rec.reason = "attached";
      emit(rec, "state");
    }
  }

  private static List<AnnotationSpan.Handler> copyHandlers(List<AnnotationSpan.Handler> value) {
    List<AnnotationSpan.Handler> out = new ArrayList<>();
    if (value == null) return out;
    for (AnnotationSpan.Handler fn : value) if (fn != null) out.add(fn);
    return out;
  }

  private static List<AnnotationSpan.Handler> normalizeHandlers(Object value) {
    if (value instanceof AnnotationSpan.Handler handler) return new ArrayList<>(List.of(handler));
    if (value instanceof List<?> list) {
      List<AnnotationSpan.Handler> out = new ArrayList<>();
      for (Object item : list) {
        if (item instanceof AnnotationSpan.Handler handler) out.add(handler);
      }
      return out;
    }
    return new ArrayList<>();
  }

  private static List<String> jsonPathSegments(String path) {
    List<String> out = new ArrayList<>();
    if (path == null || path.isEmpty()) return out;
    for (String part : path.split("\\.")) {
      String bare = part.replaceAll("\\[\\d+\\]", "");
      if (!bare.isEmpty()) out.add(bare);
    }
    return out;
  }

  private static boolean endsCapture(String line, int depth, int baseDepth) {
    if (".".equals(line)) return true;
    if (line.startsWith("=") || line.startsWith("@") || line.startsWith("!") || line.startsWith("?")) return true;
    if ("<".equals(line) || (line.startsWith("<") && line.length() > 1)) return depth <= baseDepth;
    return false;
  }

  private static Object remountValue(Object ret) {
    if (ret instanceof String text) {
      try {
        return Json.parse(text);
      } catch (RuntimeException ex) {
        return Map.of();
      }
    }
    return ret;
  }

  private static Object pointerView(Object live, List<String> container, List<String> keys) {
    Object parent = live;
    for (String seg : container) {
      if (!(parent instanceof Map<?, ?> map)) return Map.of();
      parent = map.get(seg);
    }
    if (parent instanceof List<?>) return parent;
    if (keys == null) return parent instanceof Map<?, ?> ? parent : Map.of();
    if (!(parent instanceof Map<?, ?> map)) return Map.of();
    Map<String, Object> out = new LinkedHashMap<>();
    for (String key : keys) {
      if (map.containsKey(key)) out.put(key, map.get(key));
    }
    return out;
  }

  private List<Rec> attachedSeats() {
    List<Rec> rows = new ArrayList<>();
    for (Rec rec : order) {
      if (rec == spine || !rec.attached || rec.projection || rec.path.isEmpty()) continue;
      rows.add(rec);
    }
    return rows;
  }

  private void snapGrafts(Rec rec) {
    Object spineVal = spine.engine.liveValue();
    for (Rec graft : attachedSeats()) {
      if (rec != spine && !isPrefix(rec.path, graft.path)) continue;
      Object node = dig(spineVal, graft.path);
      graft.spanNode = node;
      graft.spanSnap = node instanceof Map<?, ?> || node instanceof List<?> ? Json.deepClone(node) : node;
    }
  }

  private void restoreGraftSnap(Rec graft) {
    if (!(graft.spanNode instanceof Map<?, ?>) && !(graft.spanNode instanceof List<?>)) return;
    Object spineVal = spine.engine.liveValue();
    if (!(spineVal instanceof Map<?, ?>)) return;
    Object node = dig(spineVal, graft.path);
    if (node == graft.spanNode) copyInto(node, graft.spanSnap);
    else {
      plant((Map<String, Object>) spineVal, graft.path, graft.spanNode);
      copyInto(graft.spanNode, graft.spanSnap);
    }
  }

  private Rec graftExact(List<String> path) {
    String key = pathKey(path);
    for (Rec graft : attachedSeats()) {
      if (pathKey(graft.path).equals(key)) return graft;
    }
    return null;
  }

  private Rec graftCovering(List<String> path) {
    Rec found = null;
    for (Rec graft : attachedSeats()) {
      if (!isPrefix(graft.path, path)) continue;
      if (found == null || graft.path.size() > found.path.size()) found = graft;
    }
    return found;
  }

  private boolean remountHits(Rec owner, List<String> container, Object obj, List<String> graftPath) {
    List<String> prefix = new ArrayList<>(owner.path);
    prefix.addAll(container);
    if (isPrefix(graftPath, prefix) && graftPath.size() < prefix.size()) return true;
    if (!isPrefix(prefix, graftPath)) return false;
    List<String> rest = graftPath.subList(prefix.size(), graftPath.size());
    if (rest.isEmpty()) return true;
    Object cur = obj;
    for (String seg : rest) {
      if (!(cur instanceof Map<?, ?> map) || !map.containsKey(seg)) return false;
      cur = map.get(seg);
    }
    return true;
  }

  private void applySpanGraftPolicy(Rec rec) {
    if (rec.spanCalls.isEmpty()) return;
    Object live = rec.engine.liveValue();
    boolean[] reported = {false};
    Runnable report =
        () -> {
          if (reported[0]) return;
          reported[0] = true;
          soft("SEAT_SPAN_COVERS_GRAFT", "span did not replace an attached graft");
        };
    for (SpanCall call : rec.spanCalls) {
      List<String> container = jsonPathSegments(call.view == null ? "" : call.view.path());
      if (call.ret == null) dropCaptured(rec, live, container, call.view == null ? null : call.view.json(), report);
      else if (call.ret != AnnotationSpan.KEEP) shieldRemount(rec, container, remountValue(call.ret), report);
    }
  }

  private void dropCaptured(Rec rec, Object live, List<String> container, Object payload, Runnable report) {
    if (!(payload instanceof Map<?, ?> json)) return;
    List<String> containerPath = new ArrayList<>(rec.path);
    containerPath.addAll(container);
    Rec inside = graftCovering(containerPath);
    if (inside != null && !pathKey(inside.path).equals(pathKey(containerPath))) {
      report.run();
      restoreGraftSnap(inside);
      return;
    }
    Rec exactContainer = graftExact(containerPath);
    if (exactContainer != null) {
      report.run();
      restoreGraftSnap(exactContainer);
      return;
    }
    Object parent = live;
    for (String seg : container) {
      if (!(parent instanceof Map<?, ?> map)) return;
      parent = map.get(seg);
    }
    for (Map.Entry<?, ?> entry : json.entrySet()) {
      String key = String.valueOf(entry.getKey());
      List<String> path = new ArrayList<>(containerPath);
      path.add(key);
      Rec exact = graftExact(path);
      List<Rec> deeper = new ArrayList<>();
      for (Rec graft : attachedSeats()) if (isPrefix(path, graft.path)) deeper.add(graft);
      if (exact != null || !deeper.isEmpty()) {
        report.run();
        if (exact != null) restoreGraftSnap(exact);
        for (Rec graft : deeper) restoreGraftSnap(graft);
        if (exact == null && entry.getValue() instanceof Map<?, ?>) {
          List<String> next = new ArrayList<>(container);
          next.add(key);
          dropCaptured(rec, live, next, entry.getValue(), report);
        }
        continue;
      }
      if (parent instanceof Map<?, ?> map) map.remove(key);
    }
  }

  private void shieldRemount(Rec rec, List<String> container, Object obj, Runnable report) {
    if (!(obj instanceof Map<?, ?>) && !(obj instanceof List<?>)) return;
    for (Rec graft : attachedSeats()) {
      if (!remountHits(rec, container, obj, graft.path)) continue;
      report.run();
      restoreGraftSnap(graft);
    }
  }

  private void addRegionKey(List<Region> regions, int depth, String key) {
    for (int i = regions.size() - 1; i >= 0; i--) {
      Region region = regions.get(i);
      if (region.name == null || region.name.isEmpty() || region.depth != depth) continue;
      if (!region.keys.contains(key)) region.keys.add(key);
      return;
    }
  }

  private void applySpanLiveness(List<Region> regions, List<SpanCall> calls) {
    for (Region region : regions) region.live = true;
    if (calls.isEmpty()) return;
    int callAt = 0;
    Region site = null;
    for (Region region : regions) {
      if (!region.enclosed) {
        site = region;
        region.span = callAt < calls.size() ? calls.get(callAt) : null;
        callAt += 1;
      } else {
        region.enclosedBy = site;
      }
      SpanCall call = region.span != null ? region.span : region.enclosedBy == null ? null : region.enclosedBy.span;
      if (call == null) continue;
      if (call.ret == null) region.live = false;
      else if (call.ret != AnnotationSpan.KEEP) {
        region.live = region.span != null && region.name != null && !region.name.isEmpty();
        if (region.span != null) region.remount = remountValue(call.ret);
      }
    }
  }

  private Object regionView(Rec rec, Region region) {
    Object live = rec.engine.liveValue();
    List<String> container = region.container;
    List<String> keys = region.keys;
    if (region.remount instanceof Map<?, ?> || region.remount instanceof List<?>) {
      container = jsonPathSegments(region.span == null || region.span.view == null ? "" : region.span.view.path());
      if (region.remount instanceof List<?>) return pointerView(live, container, null);
      keys = new ArrayList<>();
      for (Object key : ((Map<?, ?>) region.remount).keySet()) keys.add(String.valueOf(key));
    }
    return pointerView(live, container, keys);
  }

  private void noteProjections(Rec rec) {
    List<Region> regions = new ArrayList<>();
    List<ProjOpen> stack = new ArrayList<>();
    List<String> keyStack = new ArrayList<>();
    int depth = 0;
    Integer captureBase = null;
    for (String line : lastPhaseLines(rec.engine.buffer())) {
      if (captureBase != null && endsCapture(line, depth, captureBase)) captureBase = null;
      if (line.startsWith("#") && !line.startsWith("#!")) {
        boolean enclosed = captureBase != null;
        String name = line.substring(1).trim();
        List<String> parentPath = new ArrayList<>(rec.path);
        for (int i = stack.size() - 1; i >= 0; i--) {
          if (stack.get(i).depth < depth) {
            parentPath = new ArrayList<>(stack.get(i).path);
            break;
          }
        }
        List<String> path = new ArrayList<>(parentPath);
        if (!name.isEmpty()) path.add(name);
        Region region = new Region();
        region.name = name;
        region.depth = depth;
        region.path = path;
        region.container = new ArrayList<>();
        for (String key : keyStack) if (!key.isEmpty()) region.container.add(key);
        region.id = name.isEmpty() ? "" : "proj:" + rec.id + ":" + pathKey(path);
        region.enclosed = enclosed;
        regions.add(region);
        if (!name.isEmpty()) stack.add(new ProjOpen(depth, path, region.id));
        if (!enclosed) captureBase = depth;
        continue;
      }
      if (">".equals(line) || "-".equals(line)) {
        depth += 1;
        keyStack.add("");
        continue;
      }
      if (line.startsWith(">") && line.endsWith("-") && line.length() > 2) {
        String key = line.substring(1, line.length() - 1);
        addRegionKey(regions, depth, key);
        depth += 1;
        keyStack.add(key);
        continue;
      }
      if (line.startsWith(">") && line.length() > 1) {
        String key = line.substring(1);
        addRegionKey(regions, depth, key);
        depth += 1;
        keyStack.add(key);
        continue;
      }
      if ("<".equals(line) || (line.startsWith("<") && line.length() > 1)) {
        depth = Math.max(0, depth - 1);
        if (!keyStack.isEmpty()) keyStack.remove(keyStack.size() - 1);
        while (!stack.isEmpty() && stack.get(stack.size() - 1).depth > depth) stack.remove(stack.size() - 1);
        continue;
      }
      int colon = line.indexOf(':');
      if (colon > 0 && !line.startsWith("!") && !line.startsWith("@") && !line.startsWith("=") && !line.startsWith("&") && !line.startsWith("?")) {
        addRegionKey(regions, depth, line.substring(0, colon));
      }
    }
    applySpanLiveness(regions, rec.spanCalls);
    Set<String> seen = new java.util.HashSet<>();
    for (Region region : regions) {
      if (region.name == null || region.name.isEmpty()) {
        soft("PROJECTION_NAME_EMPTY", "empty projection name");
        continue;
      }
      if (!region.live) continue;
      if (!seen.add(region.id)) {
        soft("PROJECTION_NAME_DUP", "duplicate projection name");
        continue;
      }
      touchProjection(rec, region);
    }
    for (Rec other : new ArrayList<>(order)) {
      if (!other.projection || "absent".equals(other.state) || !rec.id.equals(other.ownerId)) continue;
      if (seen.contains(other.id)) continue;
      other.state = "absent";
      other.reason = "left";
      other.attached = false;
      clearMount(other);
      emit(other, "leave");
    }
  }

  private void touchProjection(Rec rec, Region region) {
    Object view = regionView(rec, region);
    applyMount(rec, region, view);
    Rec existing = byId.get(region.id);
    if (existing != null) {
      existing.ownerId = rec.id;
      existing.logSeq = rec.logSeq;
      existing.attached = true;
      existing.regionView = view;
      if ("absent".equals(existing.state)) {
        existing.state = "partial";
        existing.reason = "projected";
        emit(existing, "enter");
      }
      return;
    }
    List<String> parent = new ArrayList<>(region.path.subList(0, region.path.size() - 1));
    Rec proj = makeEngine(region.path, meta(region.id, parent, "consumer", "object", "", mode, quantumLines, false, true));
    proj.ownerId = rec.id;
    proj.regionView = view;
    proj.state = "partial";
    proj.reason = "projected";
    proj.attached = true;
    proj.logSeq = rec.logSeq;
    emit(proj, "enter");
  }

  private static List<String> lastPhaseLines(String text) {
    String[] lines = (text == null ? "" : text).split("\\r\\n|\\n|\\r", -1);
    int lastDot = -1;
    int prevDot = -1;
    for (int i = 0; i < lines.length; i++) {
      if (!".".equals(lines[i])) continue;
      prevDot = lastDot;
      lastDot = i;
    }
    int start = prevDot + 1;
    int end = lastDot < 0 ? lines.length : lastDot;
    List<String> out = new ArrayList<>();
    for (int i = start; i < end; i++) out.add(lines[i]);
    return out;
  }

  private void pumpJoins() {
    for (Job job : joins) {
      if (!"pending".equals(job.status)) continue;
      List<Map<String, Object>> snaps = new ArrayList<>();
      boolean ready = true;
      for (List<String> path : job.paths) {
        Rec rec = find(path, List.of());
        if (rec == null || rec.logSeq < job.cut) {
          ready = false;
          break;
        }
        Object value;
        if (rec.emptyPhase) value = null;
        else {
          value = rec.engine.committedSnapshot();
          if (value == null) value = rec.engine.liveValue();
          if (value == null) {
            ready = false;
            break;
          }
        }
        Map<String, Object> snap = new LinkedHashMap<>();
        snap.put("path", new ArrayList<>(path));
        snap.put("value", rec.emptyPhase ? null : Json.parse(Json.stringify(value)));
        snaps.add(snap);
      }
      if (ready) {
        job.status = "satisfied";
        job.result = snaps;
      }
    }
  }

  private void failJoins(Rec rec, String code) {
    for (Job job : joins) {
      if (!"pending".equals(job.status)) continue;
      for (List<String> path : job.paths) {
        if (pathKey(path).equals(pathKey(rec.path))) {
          job.status = "failed";
          job.code = code;
        }
      }
    }
  }

  private void schedule() {
    if (seatsEnabled && !peerSlice) return;
    List<Rec> ready = new ArrayList<>();
    for (Rec rec : order) {
      if (rec.qAt < rec.queue.size() && !"consumer".equals(rec.role)) ready.add(rec);
    }
    if (ready.isEmpty()) return;
    if (!seatsEnabled || "split".equals(mode) || ready.size() == 1) {
      for (Rec rec : ready) {
        while (rec.qAt < rec.queue.size()) emitQueued(rec, rec.queue.size() - rec.qAt);
      }
      return;
    }
    int guard = 0;
    while (guard < 100000) {
      guard++;
      boolean any = false;
      for (Rec rec : ready) if (rec.qAt < rec.queue.size()) any = true;
      if (!any) break;
      for (Rec rec : ready) {
        if (rec.qAt >= rec.queue.size()) continue;
        if (rec.pausedOpen) {
          boolean peer = false;
          for (Rec other : ready) if (other != rec && other.qAt < other.queue.size()) peer = true;
          if (peer) {
            Map<String, Object> yield = new LinkedHashMap<>();
            yield.put("op", "yield");
            yield.put("sessionId", sessionId);
            yield.put("id", rec.id);
            outbound += ControlFrames.encodeSliceFrame(yield);
            rec.pausedOpen = false;
            continue;
          }
        }
        int quantum = rec.quantumLines == 0 ? maxHoldLines : rec.quantumLines;
        int n = Math.min(quantum, Math.min(maxHoldLines, rec.queue.size() - rec.qAt));
        emitQueued(rec, n);
      }
    }
  }

  private void emitQueued(Rec rec, int n) {
    if (n <= 0) return;
    if (!seatsEnabled) {
      for (int i = 0; i < n && rec.qAt < rec.queue.size(); i++) {
        outbound += rec.queue.get(rec.qAt++) + "\n";
      }
      return;
    }
    if (!rec.phaseSending) {
      rec.outSeq += 1;
      Map<String, Object> seqBody = new LinkedHashMap<>();
      seqBody.put("op", "seq");
      seqBody.put("sessionId", sessionId);
      seqBody.put("id", rec.id);
      seqBody.put("seq", rec.outSeq);
      outbound += ControlFrames.encodeSliceFrame(seqBody);
      rec.phaseSending = true;
    } else {
      Map<String, Object> open = new LinkedHashMap<>();
      open.put("op", "open");
      open.put("sessionId", sessionId);
      open.put("id", rec.id);
      outbound += ControlFrames.encodeSliceFrame(open);
    }
    for (int i = 0; i < n && rec.qAt < rec.queue.size(); i++) {
      String line = rec.queue.get(rec.qAt++);
      outbound += line + "\n";
      rec.openWire = (rec.openWire == null ? "" : rec.openWire) + line + "\n";
      if (".".equals(line)) {
        rec.phaseSending = false;
        rec.logSeq = rec.outSeq;
        recordClosed(rec);
        break;
      }
    }
    if (rec.phaseSending && rec.qAt < rec.queue.size()) {
      Map<String, Object> yield = new LinkedHashMap<>();
      yield.put("op", "yield");
      yield.put("sessionId", sessionId);
      yield.put("id", rec.id);
      outbound += ControlFrames.encodeSliceFrame(yield);
      rec.pausedOpen = false;
    } else {
      rec.pausedOpen = rec.phaseSending;
    }
  }

  private void leaveId(String id) {
    Rec rec = byId.get(id);
    if (rec == null) return;
    rec.api.leave();
    boundId = null;
  }

  private void abortId(String id, String code) {
    Rec rec = byId.get(id);
    if (rec == null) return;
    rec.api.abort(code);
    boundId = null;
  }

  private void ack(Map<String, Object> body) {
    Rec rec = byId.get(str(body.get("id")));
    if (rec == null) return;
    Integer n = asInt(body.get("seq"));
    if (n != null && n > rec.logSeq) soft("SLICE_ACK_AHEAD", "ack ahead");
  }

  private void resume(Map<String, Object> body) {
    Rec rec = byId.get(str(body.get("id")));
    if (rec == null) rec = find(pathOf(body.get("path")), body.get("parent") == null ? List.of() : pathOf(body.get("parent")));
    if (rec == null) {
      soft("SLICE_NOT_FOUND", "resume target missing");
      return;
    }
    Integer from = asInt(body.get("fromSeq"));
    if (from == null || from < 0) {
      soft("SLICE_PAYLOAD", "bad resume");
      return;
    }
    if (from > rec.logSeq) {
      soft("SLICE_RESUME_FUTURE", "fromSeq is in the future");
      return;
    }
    List<String> path = pathOf(body.get("path"));
    List<String> parent = body.get("parent") == null ? List.of() : pathOf(body.get("parent"));
    Integer epoch = asInt(body.get("epoch"));
    if (!pathKey(rec.path).equals(pathKey(path))
        || !pathKey(rec.parent).equals(pathKey(parent))
        || (epoch != null && epoch != rec.epoch)) {
      soft("SLICE_RESUME_MISMATCH", "resume identity mismatch");
      return;
    }
    rec.resumeFrom = from;
    rec.transport = "up";
  }

  private void snapshot(Map<String, Object> body) {
    Rec rec = byId.get(str(body.get("id")));
    if (rec == null) {
      soft("SLICE_NOT_FOUND", "snapshot target missing");
      return;
    }
    Integer seq = asInt(body.get("seq"));
    if (seq == null || rec.resumeFrom == null || !seq.equals(rec.resumeFrom) || !body.containsKey("tree")) {
      soft("SLICE_RESUME_MISMATCH", "snapshot seq does not match resume");
      return;
    }
    if (rec.logSeq > 0) return;
    Object tree = body.get("tree");
    if (tree == null) {
      rec.emptyPhase = true;
      rec.logSeq = seq;
      rec.phaseOpen = false;
      return;
    }
    String wire;
    try {
      wire = Xaiop.encode(tree);
    } catch (RuntimeException ex) {
      soft("SLICE_PAYLOAD", "snapshot tree");
      return;
    }
    if (!wire.endsWith("\n")) wire += "\n";
    rec.engine.push(wire);
    if (!wire.endsWith(".\n")) rec.engine.push(".\n");
    rec.emptyPhase = false;
    rec.logSeq = seq;
    rec.phaseOpen = false;
    if (!rec.path.isEmpty()) refreshOne(rec);
  }

  private boolean mountConflicts(List<String> path) {
    for (List<String> mounted : mounts) if (pathsConflict(mounted, path)) return true;
    return false;
  }

  private void applyMount(Rec rec, Region region, Object view) {
    boolean wanted = false;
    for (List<String> mounted : mounts) {
      if (pathKey(mounted).equals(pathKey(region.path))) wanted = true;
    }
    if (!wanted) return;
    if (!(rec.engine.liveValue() instanceof Map<?, ?> live)) return;
    List<String> rel = region.path.subList(rec.path.size(), region.path.size());
    if (rel.isEmpty()) return;
    @SuppressWarnings("unchecked")
    Map<String, Object> root = (Map<String, Object>) live;
    plant(root, new ArrayList<>(rel), view);
  }

  private void clearMount(Rec proj) {
    boolean wanted = false;
    for (List<String> mounted : mounts) {
      if (pathKey(mounted).equals(pathKey(proj.path))) wanted = true;
    }
    if (!wanted) return;
    Rec owner = proj.ownerId == null ? spine : byId.get(proj.ownerId);
    if (owner == null || !(owner.engine.liveValue() instanceof Map<?, ?> live)) return;
    List<String> rel = new ArrayList<>(proj.path.subList(owner.path.size(), proj.path.size()));
    if (rel.isEmpty()) return;
    @SuppressWarnings("unchecked")
    Map<String, Object> parent = (Map<String, Object>) live;
    for (int i = 0; i < rel.size() - 1; i++) {
      Object next = parent.get(rel.get(i));
      if (!(next instanceof Map<?, ?> map)) return;
      @SuppressWarnings("unchecked")
      Map<String, Object> typed = (Map<String, Object>) map;
      parent = typed;
    }
    parent.remove(rel.get(rel.size() - 1));
  }

  private boolean conflicts(List<String> path, List<String> parent) {
    List<String> declared = parent == null ? List.of() : parent;
    for (Rec rec : order) {
      if (rec.projection || "absent".equals(rec.state) || rec.path.isEmpty() || path.isEmpty()) continue;
      if (pathKey(rec.path).equals(pathKey(path))) return true;
      if (isPrefix(rec.path, path) && pathKey(declared).equals(pathKey(rec.path))) continue;
      if (isPrefix(path, rec.path) && pathKey(rec.parent).equals(pathKey(path))) continue;
      if (pathsConflict(rec.path, path)) return true;
    }
    return false;
  }

  private boolean cycle(List<String> path, List<String> parent) {
    if (parent == null || parent.isEmpty()) return false;
    List<String> seen = new ArrayList<>();
    seen.add(pathKey(path));
    List<String> cur = parent;
    while (cur != null && !cur.isEmpty()) {
      String key = pathKey(cur);
      if (seen.contains(key)) return true;
      seen.add(key);
      Rec rec = seatByPath(cur);
      if (rec == null) return false;
      cur = rec.parent;
    }
    return false;
  }

  private Rec find(List<String> path, List<String> parent) {
    return byIdentity.get(identityKey(parent, path));
  }

  private Rec seatByPath(List<String> path) {
    String key = pathKey(path);
    for (Rec rec : order) if (pathKey(rec.path).equals(key)) return rec;
    return null;
  }

  private void abortBound(String code) {
    Rec rec = boundId == null ? null : byId.get(boundId);
    boundId = null;
    expectSeq = null;
    if (rec != null && !"absent".equals(rec.state)) rec.api.abort(code);
  }

  private void soft(String code, String message) {
    if (onSeatError != null) onSeatError.accept(new SeatError(code, message));
  }

  private void emit(Rec rec, String type) {
    Map<String, Object> ev = new LinkedHashMap<>();
    ev.put("type", type);
    ev.put("sessionId", sessionId);
    ev.put("parent", rec.parent.isEmpty() ? null : new ArrayList<>(rec.parent));
    ev.put("path", new ArrayList<>(rec.path));
    ev.put("logSeq", rec.logSeq);
    ev.put("state", rec.state);
    ev.put("reason", rec.reason);
    ev.put("provisional", false);
    ev.put("value", "phase".equals(type) ? rec.api.value() : null);
    ev.put("code", rec.code);
    for (Consumer<Map<String, Object>> fn : List.copyOf(listeners.getOrDefault(type, List.of()))) fn.accept(ev);
  }

  private List<String> completeLines(String text) {
    String src = lineCarry + (text == null ? "" : text);
    List<String> lines = new ArrayList<>();
    int i = 0;
    while (i < src.length()) {
      int n = src.indexOf('\n', i);
      int r = src.indexOf('\r', i);
      int cut;
      if (n >= 0 && r >= 0) cut = Math.min(n, r);
      else cut = n >= 0 ? n : r;
      if (cut < 0) {
        lineCarry = src.substring(i);
        return lines;
      }
      if (src.charAt(cut) == '\r' && cut + 1 >= src.length()) {
        lineCarry = src.substring(i);
        return lines;
      }
      int end = cut;
      if (src.charAt(cut) == '\r' && src.charAt(cut + 1) == '\n') end = cut + 1;
      lines.add(src.substring(i, cut));
      i = end + 1;
    }
    lineCarry = "";
    return lines;
  }

  private static boolean pathsConflict(List<String> a, List<String> b) {
    if (a.isEmpty() || b.isEmpty()) return false;
    return isPrefix(a, b) || isPrefix(b, a);
  }

  private static boolean watchCovers(List<List<String>> watches, List<String> path) {
    if (watches == null || watches.isEmpty()) return true;
    for (List<String> watch : watches) {
      if (isPrefix(watch, path) || isPrefix(path, watch)) return true;
    }
    return false;
  }

  @SuppressWarnings("unchecked")
  private static Object filterWatched(Object value, List<List<String>> watches) {
    if (watches == null || watches.isEmpty() || !(value instanceof Map<?, ?> map)) return value;
    Map<String, Object> out = new LinkedHashMap<>();
    for (Map.Entry<?, ?> entry : map.entrySet()) {
      String key = String.valueOf(entry.getKey());
      List<List<String>> nested = new ArrayList<>();
      boolean keep = false;
      boolean whole = false;
      for (List<String> watch : watches) {
        if (watch.isEmpty() || !watch.get(0).equals(key)) continue;
        keep = true;
        if (watch.size() == 1) whole = true;
        else nested.add(watch.subList(1, watch.size()));
      }
      if (!keep) continue;
      out.put(key, whole ? entry.getValue() : filterWatched(entry.getValue(), nested));
    }
    return out;
  }

  private static boolean isPrefix(List<String> a, List<String> b) {
    if (a == null || b == null || a.size() > b.size()) return false;
    for (int i = 0; i < a.size(); i++) if (!a.get(i).equals(b.get(i))) return false;
    return true;
  }

  private static String pathKey(List<String> path) {
    if (path == null || path.isEmpty()) return "[]";
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < path.size(); i++) {
      if (i > 0) sb.append(',');
      sb.append(Json.stringify(path.get(i)));
    }
    return sb.append(']').toString();
  }

  private static String identityKey(List<String> parent, List<String> path) {
    return pathKey(parent) + "|" + pathKey(path);
  }

  @SuppressWarnings("unchecked")
  private static Object dig(Object value, List<String> path) {
    Object cur = value;
    for (String seg : path) {
      if (!(cur instanceof Map<?, ?> map)) return null;
      cur = ((Map<String, Object>) map).get(seg);
    }
    return cur;
  }

  @SuppressWarnings("unchecked")
  private static void plant(Map<String, Object> root, List<String> path, Object node) {
    if (path.isEmpty()) return;
    Map<String, Object> cur = root;
    for (int i = 0; i < path.size() - 1; i++) {
      Object next = cur.get(path.get(i));
      if (!(next instanceof Map<?, ?>)) {
        next = new LinkedHashMap<String, Object>();
        cur.put(path.get(i), next);
      }
      cur = (Map<String, Object>) next;
    }
    cur.put(path.get(path.size() - 1), node);
  }

  private static List<String> pathOf(Object value) {
    List<String> out = new ArrayList<>();
    if (value instanceof List<?> list) {
      for (Object item : list) out.add(String.valueOf(item));
    }
    return out;
  }

  private static Map<String, Object> asMap(Object body) {
    Map<String, Object> out = new LinkedHashMap<>();
    if (body instanceof Map<?, ?> map) {
      for (Map.Entry<?, ?> e : map.entrySet()) out.put(String.valueOf(e.getKey()), e.getValue());
    }
    return out;
  }

  private static Integer asInt(Object value) {
    if (value instanceof Integer i) return i;
    if (value instanceof Long l && l >= Integer.MIN_VALUE && l <= Integer.MAX_VALUE) return l.intValue();
    if (value instanceof Double d && !d.isNaN() && d == Math.rint(d)) return d.intValue();
    if (value instanceof Number n) {
      double d = n.doubleValue();
      if (!Double.isNaN(d) && d == Math.rint(d)) return (int) d;
    }
    return null;
  }

  private static int intOrInvalid(Object value) {
    Integer n = asInt(value);
    return n == null ? -1 : n;
  }

  private static String str(Object value) {
    return value == null ? "" : String.valueOf(value);
  }

  private static Meta meta(
      String id,
      List<String> parent,
      String role,
      String root,
      String token,
      String mode,
      int quantum,
      boolean mount,
      boolean projection) {
    Meta meta = new Meta();
    meta.id = id;
    meta.parent = parent;
    meta.role = role;
    meta.root = root;
    meta.token = token;
    meta.mode = mode;
    meta.quantumLines = quantum;
    meta.mount = mount;
    meta.projection = projection;
    return meta;
  }

  /** Construction options. Absent fields keep the Node defaults. */
  public static final class Options {
    public boolean seats;
    public String mode;
    public Integer quantumLines;
    public Integer maxHoldLines;
    public boolean symbolKeys;
    public String sessionId;
    public Integer epoch;
    public String role;
    public Consumer<SeatError> onSeatError;
    public java.util.function.Function<java.util.Map<String, Object>, Object> onDecide;
    public List<AnnotationSpan.Handler> annotationSpan;
  }

  public static final class SeatError extends RuntimeException {
    private final String code;

    public SeatError(String code, String message) {
      super(message == null || message.isEmpty() ? code : message);
      this.code = code;
    }

    public String code() {
      return code;
    }
  }

  public final class Seat {
    private final Rec rec;

    Seat(Rec rec) {
      this.rec = rec;
    }

    public List<String> path() {
      return List.copyOf(rec.path);
    }

    public String state() {
      return rec.state;
    }

    public String reason() {
      return rec.reason;
    }

    public String transport() {
      return rec.transport;
    }

    public int logSeq() {
      return rec.logSeq;
    }

    public int phaseEvents() {
      return rec.phaseEvents;
    }

    public Map<String, Object> trace() {
      Map<String, Object> trace = new LinkedHashMap<>();
      trace.put("sessionId", sessionId);
      trace.put("parent", rec.parent.isEmpty() ? null : List.copyOf(rec.parent));
      trace.put("path", List.copyOf(rec.path));
      trace.put("logSeq", rec.logSeq);
      trace.put("epoch", rec.epoch);
      return trace;
    }

    public Object value() {
      if (rec.emptyPhase) return null;
      if (rec.projection) {
        Object view = rec.regionView == null ? Map.of() : rec.regionView;
        if (rec.watches != null && !rec.watches.isEmpty()) return filterWatched(view, rec.watches);
        return view;
      }
      Object live = rec.engine.liveValue();
      Object resolved = live != null ? live : rec.engine.committedSnapshot() != null ? rec.engine.committedSnapshot() : rec.engine.snapshot();
      if (rec.watches != null && !rec.watches.isEmpty()) return filterWatched(resolved, rec.watches);
      return resolved;
    }

    public List<String> escapePaths() {
      return rec.lastEscapes == null ? List.of() : List.copyOf(rec.lastEscapes);
    }

    public Seat watch(List<String> path) {
      if (path == null) throw new SeatError("SLICE_PAYLOAD", "watch path must be a segment list");
      if (rec.watches == null) rec.watches = new ArrayList<>();
      rec.watches.add(new ArrayList<>(path));
      rec.engine.watch(path);
      return this;
    }

    public Seat retainEvents() {
      rec.engine.retainEvents();
      return this;
    }

    public java.util.List<String> events() {
      return rec.engine.events();
    }

    public Object read(boolean provisional) {
      if (provisional) return rec.engine.liveValue();
      return rec.engine.snapshot();
    }

    public void write(String text) {
      if (closed || ("absent".equals(rec.state) && "aborted".equals(rec.reason))) {
        throw new SeatError("LANE_CLOSED", "lane is closed");
      }
      if ("consumer".equals(rec.role)) throw new SeatError("SLICE_WRITE_REJECTED", "consumer cannot write");
      queueWrite(rec, text);
    }

    public void writePhase(Object value) {
      String text = Xaiop.encode(value);
      if (!text.endsWith(".\n") && !text.endsWith(".")) {
        if (!text.endsWith("\n")) text += "\n";
        text += ".\n";
      }
      write(text);
    }

    public void leave() {
      rec.state = "absent";
      rec.reason = "left";
      emit(rec, "leave");
      emit(rec, "state");
      failJoins(rec, "JOIN_SEAT_LEFT");
    }

    public void abort(String code) {
      rec.openWire = "";
      rec.phaseSending = false;
      rec.queue.clear();
      rec.qAt = 0;
      rec.state = "absent";
      rec.reason = "aborted";
      rec.code = code == null ? "aborted" : code;
      emit(rec, "abort");
      emit(rec, "state");
      failJoins(rec, "JOIN_SEAT_ABORTED");
    }

    public Seat budget(int n) {
      rec.engine.budget(n);
      return this;
    }

    public int bufferLength() {
      return rec.engine.bufferStats().length;
    }

    public Seat onBudget(Consumer<DotCheckpointEngine.BufferStats> fn) {
      rec.engine.onBudget(fn);
      return this;
    }

    public Seat lineLimit(int n) {
      rec.engine.lineLimit(n);
      return this;
    }

    public Seat treeLimit(int n) {
      rec.engine.treeLimit(n);
      return this;
    }

    public Seat onLimit(Consumer<Map<String, Object>> fn) {
      rec.engine.onLimit(fn);
      return this;
    }

    public Object compact() {
      return rec.engine.compactCommitted();
    }

    public Object compact(boolean dropHistory) {
      return rec.engine.compactCommitted(dropHistory);
    }
  }

  public static final class Join {
    private final Job job;

    Join(Job job) {
      this.job = job;
    }

    public String status() {
      return job.status;
    }

    public String code() {
      return job.code;
    }

    public List<Map<String, Object>> result() {
      return job.result;
    }

    public void abort() {
      if ("pending".equals(job.status)) {
        job.status = "failed";
        job.code = "JOIN_ABORTED";
      }
    }
  }

  private final class Rec {
    String id;
    List<String> path;
    List<String> parent;
    String role;
    String root;
    String token;
    String mode;
    int quantumLines;
    boolean mount;
    boolean projection;
    String state;
    String reason;
    String transport;
    int logSeq;
    int phaseEvents;
    boolean attached;
    boolean phaseOpen;
    int epoch;
    String code;
    boolean parentAbsent;
    String ownerId;
    String writeCarry;
    List<List<String>> watches;
    Object shellNode;
    Map<String, Object> shellKeys;
    Object adopted;
    boolean emptyPhase;
    Object held;
    boolean lifted;
    Integer resumeFrom;
    List<String> queue = new ArrayList<>();
    int qAt;
    int outSeq;
    boolean phaseSending;
    boolean pausedOpen;
    String openWire = "";
    Seat api;
    DotCheckpointEngine engine;
    final List<SpanCall> spanCalls = new ArrayList<>();
    boolean hasSpan;
    List<String> lastEscapes = List.of();
    Object regionView;
    Object spanNode;
    Object spanSnap;
  }

  private final class Job {
    List<List<String>> paths;
    int cut;
    boolean requirePresent;
    String status;
    String code;
    List<Map<String, Object>> result;

    Join api() {
      return new Join(this);
    }
  }

  private static final class ProjOpen {
    final int depth;
    final List<String> path;
    final String id;

    ProjOpen(int depth, List<String> path, String id) {
      this.depth = depth;
      this.path = path;
      this.id = id;
    }
  }

  private static final class Meta {
    String id;
    List<String> parent;
    String role;
    String root;
    String token;
    String mode;
    int quantumLines;
    boolean mount;
    boolean projection;
    List<AnnotationSpan.Handler> annotationSpan;
  }

  private static final class SpanCall {
    final Object ret;
    final AnnotationSpan.View view;

    SpanCall(Object ret, AnnotationSpan.View view) {
      this.ret = ret;
      this.view = view;
    }
  }

  private static final class Region {
    String name;
    int depth;
    List<String> path;
    List<String> container;
    final List<String> keys = new ArrayList<>();
    String id;
    boolean live = true;
    boolean enclosed;
    Region enclosedBy;
    SpanCall span;
    Object remount;
  }
}
