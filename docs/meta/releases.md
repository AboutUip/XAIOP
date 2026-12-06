# Releases

[English](releases.md) · [简体中文](releases.zh-CN.md)

| Field | Value |
| --- | --- |
| Document ID | `META-REL` |
| Status | Informative |
| Last updated | 2026-12-06 |
| Normative | **No** — release index; seal rules live in `META-VER` |
| Depends on | `META-VER`, `META-REV` |

---

## 1. Purpose

Index of **immutable** protocol and SDK releases (GitHub Releases style).

- Sealed protocol package versions **do not** move when a newer package is sealed.  
- Published SDK package versions **do not** rewrite prior version numbers.  
- Normative seal rules: [status-and-versioning.md](status-and-versioning.md).

---

## 2. Protocol packages (sealed)

| Protocol | Status | Wire highlights | Git tag (recommended) |
| --- | --- | --- | --- |
| `0.8.0` | **Frozen** | Closed cursor operators: `+`, move and copy with `>>`, `%`, ranges and `?-1`, element addresses. No further cursor operators | `protocol-v0.8.0` |
| `0.7.0` | **Frozen** | Content `\n`/`\r`/`\\` (always on); Label U+001F dialect | `protocol-v0.7.0` |
| `0.6.0` | Frozen | `#` custom annotation transmission; prior `&` / `@` / `!` / `=` | `protocol-v0.6.0` |
| `0.5.0` | Frozen | `&path` delete; prior `@` / `!` / `=` | `protocol-v0.5.0` |
| `0.4.0` | Frozen | `@` create-or-enter; `!` broadcast | `protocol-v0.4.0` |
| `0.3.0` | Frozen | Named-array re-enter append | `protocol-v0.3.0` |

Full narrative history: [revisions.md](revisions.md).

---

## 3. SDK packages (Node.js `@xuan0104/xaiop`)

From **0.17.0** the npm name is [`@xuan0104/xaiop`](https://www.npmjs.com/package/@xuan0104/xaiop). **0.15.1** and earlier stay [`@bylan280/xaiop`](https://www.npmjs.com/package/@bylan280/xaiop).

| SDK | Implements protocol | Git tag (recommended) | Notes |
| --- | --- | --- | --- |
| `0.19.0` | `0.8.0` Frozen | `sdk-nodejs-v0.19.0` | Published. npm `@xuan0104/xaiop@0.19.0` · Maven `io.github.aboutuip:xaiop:0.19.0` · PyPI `xaiop` 0.19.0 · Go `xaiop-sdk/go/v0.19.0`. [release-notes-2026-12-06-sdk-0.19.0.md](release-notes-2026-12-06-sdk-0.19.0.md) |
| `0.18.0` | `0.7.0` Frozen | `sdk-nodejs-v0.18.0` | Opt-in seats: `XaiopSession`, `#!xaiop/slice/v1`, cross yield, named join, `#` projection kept out of JSON. `seats: false` matches 0.17.1. npm `@xuan0104/xaiop@0.18.0` · Maven `io.github.aboutuip:xaiop:0.18.0` · PyPI `xaiop` 0.18.0 · Go `xaiop-sdk/go/v0.18.0`. [release-notes-2026-12-06-sdk-0.18.0.md](release-notes-2026-12-06-sdk-0.18.0.md) |
| `0.17.1` | `0.7.0` Frozen | `sdk-nodejs-v0.17.1` | Decide hook `onDecide`. Event log is dropped after each call unless retained. A path watch skips sibling subtrees. A receive-buffer `budget` notifies once per crossing. Wire unchanged. Registries still serve **0.17.0**; this tree is not published yet. [release-notes-2026-12-05-sdk-0.17.1.md](release-notes-2026-12-05-sdk-0.17.1.md) |
| `0.17.0` | `0.7.0` Frozen | `sdk-nodejs-v0.17.0` | Published [`@xuan0104/xaiop@0.17.0`](https://www.npmjs.com/package/@xuan0104/xaiop) — byte scan `XaiopByteParser` / `XaiopSink` on the Frozen 0.7.0 wire. [release-notes-2026-12-02-sdk-0.17.0.md](release-notes-2026-12-02-sdk-0.17.0.md) |
| `0.16.0` | `0.7.0` Draft | `sdk-nodejs-v0.16.0` | 2026-08-27 tree (`?` / bare `&` / Content escapes / `LINE_KIND.SELECT`). Superseded by **0.17.0** before registry publish. [release-notes-2026-08-27-sdk-0.16.0.md](release-notes-2026-08-27-sdk-0.16.0.md) |
| `0.15.1` | `0.6.0` | `sdk-nodejs-v0.15.1` | **npm published** as `@bylan280/xaiop@0.15.1` — [release-notes-2026-08-09-nodejs-npm.md](release-notes-2026-08-09-nodejs-npm.md); Perf tip **2026-08-09** extreme hot-path — [release-notes-2026-08-09-sdk-extreme-perf-internal.md](release-notes-2026-08-09-sdk-extreme-perf-internal.md); prior: single Diff materialize + faster `cloneJson`; still protocol **0.6.0** |
| `0.15.0` | `0.6.0` | `sdk-nodejs-v0.15.0` | `bufferStats` / `compactCommitted` (long-session wire discard); still protocol **0.6.0** |
| `0.14.3` | `0.6.0` | `sdk-nodejs-v0.14.3` | `@` cumulative Diff (D2); optional `onChunk` / `emitDiff:false`; still protocol **0.6.0** |
| `0.14.2` | `0.6.0` | `sdk-nodejs-v0.14.2` | Diff isolation after `.` (D1); keyed-state modeling docs / NG6; still protocol **0.6.0** |
| `0.14.1` | `0.6.0` | `sdk-nodejs-v0.14.1` | `#!xaiop/seq/v1` → `meta.logSeq`; stamp on pushJson / `ResumeWireLog.wiresAfter`; two-seq docs; still protocol **0.6.0** |
| `0.14.0` | `0.6.0` | `sdk-nodejs-v0.14.0` | SDK Control Root `#!` demux; session / seq / resume / ack / snapshot; Span hard-skip `#!`; still protocol **0.6.0** |
| `0.13.0` | `0.6.0` | `sdk-nodejs-v0.13.0` | Annotation Span (`onAnnotationSpan`); typeCheck escape for span region; still protocol **0.6.0** |
| `0.12.0` | `0.6.0` | `sdk-nodejs-v0.12.0` | Buffer line intercept (`onLineIntercept`); still protocol **0.6.0** |
| `0.11.0` | `0.6.0` | `sdk-nodejs-v0.11.0` | Parse `#` custom-annotation lines; implements protocol **0.6.0** |
| `0.10.0` | `0.5.0` | `sdk-nodejs-v0.10.0` | Type registry / freeze checks; WS `pushTypeConsistency` |
| `0.9.0` | `0.5.0` | `sdk-nodejs-v0.9.0` | TypeScript; `core` / `browser` / Node entries; `&` + `cover` |
| `0.8.0` | `0.5.0` | `sdk-nodejs-v0.8.0` | `&` parse; optional `cover` Diff (JS source) |
| `0.7.0` | `0.4.0` (as declared at publish) | `sdk-nodejs-v0.7.0` | Parse history |
| `0.6.0` | `0.4.0` | `sdk-nodejs-v0.6.0` | `@` / `!` alignment |

### SDK packages (Java `io.github.aboutuip:xaiop`)

Maven Central: [`io.github.aboutuip:xaiop`](https://central.sonatype.com/artifact/io.github.aboutuip/xaiop). Java packages remain `io.xaiop.*`. Older notes may still write the unpublished GAV `io.xaiop:xaiop`. Install: [../sdk/java/README.md#install](../sdk/java/README.md#install).

| SDK | Protocol implemented | Notes |
| --- | --- | --- |
| `0.19.0` | `0.8.0` Frozen | Published `io.github.aboutuip:xaiop:0.19.0`. [release-notes-2026-12-06-sdk-0.19.0.md](release-notes-2026-12-06-sdk-0.19.0.md) |
| `0.17.0` | `0.7.0` Frozen | Published `io.github.aboutuip:xaiop:0.17.0` — byte scan. [release-notes-2026-12-02-sdk-0.17.0.md](release-notes-2026-12-02-sdk-0.17.0.md) |
| `0.16.0` | `0.7.0` Draft | 2026-08-27 tree, same product surface as Node **0.16.0**. Superseded by **0.17.0** before deploy. Central never served **0.15.1**. [release-notes-2026-08-27-sdk-0.16.0.md](release-notes-2026-08-27-sdk-0.16.0.md) |
| `0.15.1` | `0.6.0` | Stream consumer wires cover/history/typeCheck/control/intercept/Annotation Span + `chunks()`; **2026-08-09** extreme hot-path (float fast path · encode scans · checkpoint) — [release-notes-2026-08-09-sdk-extreme-perf-internal.md](release-notes-2026-08-09-sdk-extreme-perf-internal.md); **2026-08-08** internal Diff/history — [release-notes-2026-08-08-java-0.15.1-internal.md](release-notes-2026-08-08-java-0.15.1-internal.md). Living parity: [../sdk/java/ALIGNMENT.md](../sdk/java/ALIGNMENT.md) |
| `0.15.0` | `0.6.0` | Full Node-aligned surface: WS · Control Root · cover · typeCheck · intercept / Annotation Span · history · buffer compact |
| `0.5.0` | `0.4.0` | `XaiopStream` consumer (HTTP / SSE / RAW); still wire **0.4.0** |
| `0.4.0` | `0.4.0` | parse · encode · merge · checkpoint |


### SDK packages (Python `xaiop` · Go module)

Go: `go get github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.17.0` — [pkg.go.dev](https://pkg.go.dev/github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.17.0). Prior tag `v0.15.1`. [install](../sdk/go/README.md#install).

| SDK | Protocol | Notes |
| --- | --- | --- |
| Python **0.19.0** · Go **0.19.0** | `0.8.0` Frozen | Published. PyPI `xaiop` 0.19.0 · Go `xaiop-sdk/go/v0.19.0`. [release-notes-2026-12-06-sdk-0.19.0.md](release-notes-2026-12-06-sdk-0.19.0.md) |
| Python **0.17.0** | `0.7.0` Frozen | Published [`xaiop` 0.17.0](https://pypi.org/project/xaiop/0.17.0/) — byte scan. [release-notes-2026-12-02-sdk-0.17.0.md](release-notes-2026-12-02-sdk-0.17.0.md) |
| Go **0.17.0** | `0.7.0` Frozen | Published tag `xaiop-sdk/go/v0.17.0` — byte scan. [release-notes-2026-12-02-sdk-0.17.0.md](release-notes-2026-12-02-sdk-0.17.0.md) |
| Python **0.16.0** | `0.7.0` Draft | 2026-08-27 tree. Superseded by **0.17.0** before publish. PyPI never served **0.15.1**. [release-notes-2026-08-27-sdk-0.16.0.md](release-notes-2026-08-27-sdk-0.16.0.md) |
| Go **0.16.0** | `0.7.0` Draft | 2026-08-27 tree. Superseded by **0.17.0** before tagging. [release-notes-2026-08-27-sdk-0.16.0.md](release-notes-2026-08-27-sdk-0.16.0.md) |
| Python **0.15.1** | `0.6.0` | Official product port (stable); **2026-08-09** extreme hot-path — [release-notes-2026-08-09-sdk-extreme-perf-internal.md](release-notes-2026-08-09-sdk-extreme-perf-internal.md); **2026-08-08** clone/history — [release-notes-2026-08-08-python-0.15.1-internal.md](release-notes-2026-08-08-python-0.15.1-internal.md); [../sdk/python/ALIGNMENT.md](../sdk/python/ALIGNMENT.md) |
| Python **0.15.0a1** | `0.6.0` | Official product port (alpha archive); [release-notes-2026-08-07-python-0.15.0a1.md](release-notes-2026-08-07-python-0.15.0a1.md) |
| Go **0.15.1** | `0.6.0` | Official product port (stable); **2026-08-09** extreme hot-path (chunked ingest O(n²) fixes) — [release-notes-2026-08-09-sdk-extreme-perf-internal.md](release-notes-2026-08-09-sdk-extreme-perf-internal.md); product golden **50** + core-wire **46**; [../sdk/go/ALIGNMENT.md](../sdk/go/ALIGNMENT.md) · [release-notes-2026-08-08-go-0.15.1.md](release-notes-2026-08-08-go-0.15.1.md) |
| Go **0.15.0-alpha.1** | `0.6.0` | Product promotion development archive |
| Go **0.6.0-alpha.2** | `0.6.0` | Core-protocol track archive (STRICT wire); fuzz + expanded core-wire |

Other languages: declare their own sealed mapping in language READMEs.

---

## 4. Release notes & announcements

| Date | Notes |
| --- | --- |
| 2026-12-06 | [release-notes-2026-12-06-sdk-0.19.0.md](release-notes-2026-12-06-sdk-0.19.0.md) — SDK **0.19.0** published; protocol **0.8.0** Frozen; npm `@xuan0104/xaiop@0.19.0` · Maven `io.github.aboutuip:xaiop:0.19.0` · PyPI `xaiop` 0.19.0 · Go `xaiop-sdk/go/v0.19.0` |
| 2026-12-06 | [release-notes-2026-12-06-sdk-0.18.0.md](release-notes-2026-12-06-sdk-0.18.0.md) — SDK **0.18.0** opt-in seats; protocol **0.7.0** Frozen; npm `@xuan0104/xaiop@0.18.0` · Maven Central `io.github.aboutuip:xaiop:0.18.0` · PyPI `xaiop` 0.18.0 · Go `xaiop-sdk/go/v0.18.0` |
| 2026-12-05 | [release-notes-2026-12-05-sdk-0.17.1.md](release-notes-2026-12-05-sdk-0.17.1.md) — SDK **0.17.1** decide hook, memory switches, buffer watermark; protocol **0.7.0** Frozen; not published to registries yet |
| 2026-12-02 | [release-notes-2026-12-02-sdk-0.17.0.md](release-notes-2026-12-02-sdk-0.17.0.md) — SDK **0.17.0** (byte scan); protocol **0.7.0** Frozen; npm `@xuan0104/xaiop` · Maven Central `io.github.aboutuip:xaiop` · PyPI `xaiop` · Go `xaiop-sdk/go/v0.17.0` |
| 2026-08-27 | [release-notes-2026-08-27-sdk-0.16.0.md](release-notes-2026-08-27-sdk-0.16.0.md) — SDK **0.16.0** tree (protocol **0.7.0** was still Draft). Superseded before publish |
| 2026-08-09 | [release-notes-2026-08-09-nodejs-npm.md](release-notes-2026-08-09-nodejs-npm.md) — first npm publish **`@bylan280/xaiop@0.15.1`** |
| 2026-08-09 | [release-notes-2026-08-09-sdk-extreme-perf-internal.md](release-notes-2026-08-09-sdk-extreme-perf-internal.md) — Node/Java/Python/Go tip **0.15.1** extreme hot-path (no version bump) |
| 2026-08-08 | [release-notes-2026-08-08-go-0.15.1.md](release-notes-2026-08-08-go-0.15.1.md) — Go `0.15.1` stable official port (exit alpha) |
| 2026-08-08 | [release-notes-2026-08-08-python-0.15.1-internal.md](release-notes-2026-08-08-python-0.15.1-internal.md) — Python `0.15.1` internal clone / history / checkpoint structure (no version bump) |
| 2026-08-08 | [release-notes-2026-08-08-java-0.15.1-internal.md](release-notes-2026-08-08-java-0.15.1-internal.md) — Java `0.15.1` internal perf / checkpoint structure (no version bump) |
| 2026-08-08 | [release-notes-2026-08-08-python-0.15.1.md](release-notes-2026-08-08-python-0.15.1.md) — Python `0.15.1` stable (exit alpha) |
| 2026-08-07 | [release-notes-2026-08-07-python-0.15.0a1.md](release-notes-2026-08-07-python-0.15.0a1.md) — Python `0.15.0a1` official port alpha |
| 2026-08-06 | [release-notes-2026-08-06-core-sdk.md](release-notes-2026-08-06-core-sdk.md) — Python `0.6.0a1` · Go `0.6.0-alpha.1` core-wire + CI |
| 2026-08-06 | [release-notes-2026-08-06-java-0.15.1.md](release-notes-2026-08-06-java-0.15.1.md) — Java `0.15.1` `XaiopStream` full option wiring |
| 2026-08-06 | [release-notes-2026-08-06-java-0.15.0.md](release-notes-2026-08-06-java-0.15.0.md) — Java `0.15.0` full Node parity (protocol **0.6.0**) |
| 2026-08-05 | [release-notes-2026-08-05-0.15.1.md](release-notes-2026-08-05-0.15.1.md) — Node `0.15.1` Diff/Commit perf (single materialize) |
| 2026-08-05 | [release-notes-2026-08-05-0.15.0.md](release-notes-2026-08-05-0.15.0.md) — Node `0.15.0` `bufferStats` / `compactCommitted` |
| 2026-08-05 | [release-notes-2026-08-05-0.14.3.md](release-notes-2026-08-05-0.14.3.md) — Node `0.14.3` `@` cumulative Diff (D2) / optional `onChunk` |
| 2026-08-05 | [release-notes-2026-08-05-0.14.2.md](release-notes-2026-08-05-0.14.2.md) — Node `0.14.2` Diff isolation (D1) / keyed modeling |
| 2026-08-05 | [release-notes-2026-08-05-0.14.1.md](release-notes-2026-08-05-0.14.1.md) — Node `0.14.1` `meta.logSeq` / seq stamp |
| 2026-08-05 | [release-notes-2026-08-05.md](release-notes-2026-08-05.md) — Node `0.14.0` Control Root `#!` / session / resume / ack / snapshot |
| 2026-08-04 | [release-notes-2026-08-04.md](release-notes-2026-08-04.md) — Node `0.13.0` · Java `0.5.0` · **Skills no longer provided** (retained digests under [`skills/`](../../skills/); later synced to protocol **0.6.0**) |

---

## 5. Conformance citation

Valid: “Conforms to XAIOP protocol package **0.5.0** (Frozen).”  
Invalid: “Conforms to the latest Frozen XAIOP” (no version number).
