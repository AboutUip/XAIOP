# Seats

[English](seats.md) · [简体中文](seats.zh-CN.md)

**Protocol**: 0.7.0 Frozen. This note is SDK behavior. It does not add wire grammar.

**SDK**: 0.18.0 tree. Registries still serve 0.17.0. `seats` defaults to off, and that path does not advertise `xaiop/slice/v1`.

A session is one parent tree. Each lane seat owns one checkpoint engine, one `logSeq`, and one path. The child document is rooted at the seat. The parent engine does not reparse it. `session.value()` plants the child tree onto the spine path when the seat is attached.

## Constructors

| | Node | Java | Python | Go |
| --- | --- | --- | --- | --- |
| Session | `new XaiopSession(opts)` | `new XaiopSession(opts)` | `XaiopSession(...)` | `seat.NewSession(opts)` |
| Open a lane | `openSlice` | `openSlice` | `open_slice` | `OpenSlice` |
| Spine | `session.spine` | `spine()` | `spine` | `Spine()` |
| Lookup | `seat(path)` | `seat(path)` | `seat(path)` | `Seat(path)` |
| Join | `join({ paths, logSeq })` | `join(map)` | `join(paths, log_seq)` | `Join` |
| Outbound wire | `takeOutbound()` | `takeOutbound()` | `take_outbound()` | `TakeOutbound()` |

`mode` is `"cross"` by default. `quantumLines` and `maxHoldLines` default to 32. A child role is `producer` or `consumer`. The spine may stay `duplex`.

## Slice frames

`#!xaiop/slice/v1` carries `hello`, `seq`, `open`, `yield`, `ack`, `resume`, `snapshot`, `leave`, and `abort`. Unknown fields are ignored. An unknown `op` is `SLICE_UNKNOWN_OP` and does not change the binding. A slice frame before the session hello is `SLICE_NO_SESSION`.

`seq` must be the previous accepted `logSeq + 1`. A gap is `SLICE_SEQ_GAP` and that phase is not applied. `yield` does not advance `logSeq`. One ready slice sends its queue with no yield. Two ready slices alternate in quanta.

## Join and projections

Seat state (`absent` / `partial` / `steady`) is separate from join state (`pending` / `satisfied` / `failed`). A join latches a copy of each named seat's committed value once every named seat has `logSeq >= cut`. A later phase does not unlatch it. `logSeq` of 0 is `JOIN_CUT_INVALID`.

A leading `#name` line records a projection seat. The name is not a JSON key. `#!` is not a projection. `openSlice({ path, mount: true })` reserves that path for the projection. When the phase closes, the captured keys appear under that name in the parent object. A later lane on the same path is `SEAT_PATH_CONFLICT`. The mounted key is removed when the projection leaves.

## Limits

`budget`, `lineLimit`, `treeLimit`, and their hooks are per engine. The hook return value is ignored. Crossing a limit does not abort the seat and does not compact by itself.

When `onDecide` is set, that hook runs once on the socket bytes before control frames are peeled. A dropped line never reaches a seat. The hook is not called again inside the seat engine.

A spine `@`, `=`, or named `>` that would write inside an attached seat is dropped. The seat reports `SEAT_SPINE_INTRUSION`. Later spine lines in that phase still apply. A `!` aimed inside a seat is a no-op and does not report an error.

A binding frame that begins before the newline of an unfinished document line is `SLICE_FRAME_SPLIT`. That unfinished tail is dropped and only the bound seat is aborted.

`ResumeWireLog` keeps the spine on `wiresAfter(fromSeq)`. A record that names `path` is a separate lane: its replay is stamped with `#!xaiop/slice/v1` `seq`, and it does not advance the spine cursor. `getResumeState()` with no identity returns the spine. Passing a path returns that slice. `setResumeLog` records a phase only when its `.` is sent. `resumeWire(fromSeq, identity)` replays closed phases after that cursor, and a phase that stopped at `yield` is sent again from its first line under one `seq`.

A slice that closes before the spine has named its path stays `partial` / `orphan` and can still be read. When the spine later places an object on that path, the seat becomes `steady` and `session.value()` shows the child. A `#` projection that is missing from the next closed phase returns to `absent` / `left`. The parent lane stays up.

`transportDown()` marks every cross-mode seat `down`. A split seat stays `up`. The seat state and a latched join do not change. `transportUp()` marks the cross seats `up` again.

If an attached seat's object in the spine tree is replaced, the session reports `SEAT_SPAN_COVERS_GRAFT` and puts the child object back. The seat stays `steady`.

A parent chain that loops, such as `a` under `b` and `b` under `a`, is `SLICE_PARENT_CYCLE`. The second seat is not bound. The lookup follows each seat's path, including a parent that is not the spine.

When the spine placeholder already has keys, those keys stay visible on `session.value()`. Child keys cover the same names. `seat.value()` is only the child. An empty placeholder is replaced by the child object.

A larger epoch while the seat is still live is `SLICE_HELLO_CONFLICT`, and the first binding stays. After `leave`, the same epoch continues: the next phase is the old `logSeq + 1`. After `abort`, a larger epoch starts again at `logSeq` 1.

Deleting a seat path from the spine makes that seat `partial` / `path-lost`. Its own value remains readable. An object placeholder with an array seat, or the reverse, stays `partial` / `root-mismatch` and reports `SEAT_ROOT_MISMATCH`. It does not attach. Rebuilding a compatible empty container uses the same engine and the same `logSeq`. It does not replay the child.

An empty object or empty array placeholder is adopted. Later child writes show up on that same object or array. A placeholder that already has keys stays a shell: `value()` overlays the child keys when you read.

A spine `!` that matches both outside a seat and inside it writes only the outside hits. The seat object is lifted for that phase and put back. If every hit is inside a seat, the phase is a no-op and the seat stays as it was.

A phase that is only `.` delivers `null` and counts for join. A phase that has not closed does not. `finish()` on a non-empty tail with no `.` allocates one `logSeq`. An empty `#` name reports `PROJECTION_NAME_EMPTY`. A repeated name in the same phase reports `PROJECTION_NAME_DUP` and does not create a second seat. `quantumLines: 0` still yields at `maxHoldLines` when two slices are ready.

`snapshot` seeds a slice only after `resume`, and only when `seq` equals that `fromSeq` and the slice has not closed a phase yet. A different `seq` is `SLICE_RESUME_MISMATCH` and leaves the engine untouched. A later snapshot does not replace a tree the slice already holds.

A child hello whose parent slice is not bound yet stays `partial` / `parent-absent`. It does not graft. When that parent hello arrives and the chain is not a cycle, the child becomes `hello` and can graft.

A `#` inside another projection's container is a nested projection seat. Its parent path is the outer projection. The `#` line still does not become a JSON key. A repeated name with the same parent in one phase reports `PROJECTION_NAME_DUP`.

An ack ahead of `logSeq` reports `SLICE_ACK_AHEAD` and leaves the cursor where it is. A `seq/v1` stamp beside a slice `seq` reports `SLICE_SEQ_DOUBLE` and the phase still closes once. `compact` drops committed wire and keeps `logSeq` and the live value. A decide hook that drops `.` leaves the phase open. `&` inside a child seat deletes only that seat's key.

Slice frames stay off the wire until a peer hello advertises `xaiop/slice/v1`. Queued lines go out on the next `takeOutbound` after that hello. A peer hello without the capability makes `openSlice` fail with `SLICE_PEER_CAPABILITY`, and the socket stays free of slice frames. The spine still accepts ordinary document lines.

A write that ends in `\r` does not become a line until the next chunk shows whether `\n` follows. `\r\n` is one line. A backslash-n inside a value is not a line break, so the scheduler does not yield there.

`spine.watch(["keep"])` uses a path from the session root. `session.value()` then leaves out a seat whose path is not covered, while `seat.value()` still returns that seat's full tree. `seat.watch(["m"])` is relative to the seat root, so the read of that seat keeps `m` and leaves out its siblings.

`socketBudget` watches the cross socket's inbound length. It notifies once when that length crosses the limit. A seat's own `budget` watches that seat's engine buffer. Crossing one does not fire the other. Split mode does not use the socket budget.

## Shared fixture

`xaiop-sdk/conformance/seat/cases.json` is the cross-language seat fixture. Node, Java, Python, and Go each run it.

## Annotation span

`annotationSpan` on the session is registered on every lane engine, including one created by an inbound hello. `openSlice` may append more handlers for that slice. They run in registration order. The first return other than keep wins. A projection is not a span call.

Keep is Node `undefined`, Java `AnnotationSpan.KEEP`, Python `AnnotationSpan.KEEP`, and Go `AnnotationSpanKeep`. The wire stays. Captured keys still escape type check. The projection `value()` is this phase's keys in the parent live object, the same references.

Drop is Node `null`, Java `null`, Python `None`, and Go `(nil, true)`. The `#` region is removed and those keys do not escape. Keys in the region that are not grafts disappear. If the region covers an attached graft, the graft pointer stays, the session reports `SEAT_SPAN_COVERS_GRAFT`, and the seat stays up. A projection with no body this phase is `absent` / `left`. The parent lane stays up.

An object, array, or JSON text remounts. Escaped paths are the remount keys. Graft keys inside that object are ignored and the live graft pointer stays. A remount that would replace an attached graft reports `SEAT_SPAN_COVERS_GRAFT`, then the child is planted back.

An outer `#` calls the user span once. An inner `#` does not call it again. The inner projection seat still exists. Its `value()` is a map or list of pointers into the outer object's keys, not a second checkpoint tree.

With no user span, a projection region is not added to `typeCheckEscapePaths`. A span that keeps the wire escapes the same keys as the checkpoint annotation span. Graft paths are not removed from that set.

A pending join that names a seat which leaves fails with `JOIN_SEAT_LEFT`. A satisfied join's result does not change. `close()` while a join is still pending fails it with `JOIN_SESSION_CLOSED`.

A cross `yield` does not increase `logSeq`. The next piece of that same open phase is sent with `op` `open`.
