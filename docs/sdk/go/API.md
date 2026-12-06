# XAIOP Go SDK API

[English](API.md) · [简体中文](API.zh-CN.md)

| Field | Value |
| --- | --- |
| Module | `github.com/AboutUip/XAIOP/xaiop-sdk/go` |
| SDK | **0.19.0** (this tree). The module tag is **v0.19.0** |
| Protocol | **0.8.0** Frozen (this tree). Registries serve protocol **0.8.0** Frozen |
| Install | `go get github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.18.0` · [pkg.go.dev@v0.18.0](https://pkg.go.dev/github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.18.0) |
| Parity | [ALIGNMENT.md](ALIGNMENT.md) |

## Generator

`CompileOps`, `CompileStatement`, `CompileChanges`, `EncodeAbsolute`. Default `encode` does not emit the new operators. Inserting a scalar or an array by subscript is a compile error. Element addresses are not part of materialized JSON.

Import the facade:

```go
import "github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop"
```

## Core

| API | Notes |
| --- | --- |
| `ProtocolVersion` / `SDKVersion` | `"0.7.0"` / `"0.18.0"` |
| `Parse` | STRICT ingest only |
| `ParseWithOptions` | `Compat` from `compat.Resolve` (×8 fixes) · `SymbolKeys` U+001F decode |
| `ParseCompat` | Convenience: `ParseWithOptions` + `compat.Resolve(arg)` |
| `Encode` / `EncodeOptions` | Product defaults: `style=reset`, `dotPolicy=perTopLevelKey`; ES float tokens. This is Node `encodeSync`. **No** `EncodeAsync` (CPU-bound). Label-safe JSON subset, not full RFC 8259 keys (`symbolKeys` = leading line-class only). `ParseJSONPath` / `FormatJSONPath`: JSON-path (`items[0]`); wire `@` uses `>` (`@items>it_1`). |
| `LiveParser` | Incremental feed (STRICT live). `FeedLine` = complete logical line (`""` is a syntax error). Encode trailing `\n` → `FeedText` / `Parse`, not `strings.Split` + `FeedLine` on the last empty |
| `NewXaiopByteParser` / `NewXaiopByteParserRecover` / `NewXaiopSink` / `NewXaiopSinkRecover` | Consumer byte scan. Event sequences match Node [§3.4](../nodejs/API.md#34-xaiopbyteparser--xaiopsink). `Push` / `Finish` return the batch and then drop it unless `RetainEvents`. Checkpoint `Budget` / `OnBudget` notifies once when the receive buffer length crosses that limit. `Watch` skips sibling subtrees; `On` watches its path; `WatchAll` / `OnEvent` keep the document. `OnHooks` also receives cancel and the following `recover`. `OnEvent` forwards events unchanged. `walk` has no tree. With `addressable` and `recover` `"off"`, `Value` matches `Parse`. `!` broadcast hits are ordered by object key |
| `Materialize` / `MaterializeSnapshot` | Fragment → entries |
| `MergeJSON` / `MergeToJSON` / `MergeToXAIOP` | Offline merge. Overlay parsed **alone**; `@` + `:value` append is `LiveParser` / concat parse, not merge/inject |
| `Engine` | Upload / Get / InjectJSON / InjectXAIOP · CompatMode setters. Inject = merge, not live feed |
| `PhaseEncodeJSON` / `PhaseEncodeKeyValue` | Skeleton phase push |
| `AnnotationSpanKeep` | Span keep sentinel |
| `EncodeWireLabel` / `DecodeWireLabel` / `KeyNeedsSymbolEscape` | `symbolKeys` helpers |

## Subpackages

| Package | Role |
| --- | --- |
| `xaiop/compat` | CompatPolicy ×8 IDs / defaults / `Resolve` |
| `xaiop/stream` | DotCheckpointEngine · ParseHistory · XaiopStream · Annotation Span |
| `xaiop/control` | Control Root `#!` demux / ingest / resume log |
| `xaiop/seat` | Opt-in `NewSession` / slice lanes / join (SDK 0.18.0) |
| `xaiop/types` | TypeRegistry / typeCheck / freeze |
| `xaiop/ws` | Listen / Connect (stdlib RFC6455 subset) |

## Seats

Package `xaiop/seat`, SDK **0.18.0**. Protocol stays **0.7.0** Frozen. `NewSession` with `Options.Seats == false` does not advertise `xaiop/slice/v1`. Observables match [Node §12](../nodejs/API.md#12-seats). Narrative: [../nodejs/notes/seats.md](../nodejs/notes/seats.md).

```go
import "github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/seat"

session := seat.NewSession(seat.Options{Seats: true, SessionID: "sess"})
lane, err := session.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer"})
```

| Go | Node |
| --- | --- |
| `NewSession` | `new XaiopSession` |
| `OpenSlice` | `openSlice` |
| `Seat` / `SeatAt` | `seat(path)` / `seat(path, parent)` |
| `Ingest` / `Finish` / `Value` | `ingest` / `finish` / `value` |
| `Join` | `join` |
| `TakeOutbound` | `takeOutbound` |
| `SetResumeLog` / `ResumeState` / `ResumeStateAt` / `ResumeWire` | `setResumeLog` / `getResumeState` / `resumeWire` |
| `SocketBudget` / `TransportDown` | `socketBudget` / `transportDown` |
| `Watch` / `Budget` / `OnBudget` / `TreeLimit` / `OnLimit` / `Compact` | same roles |
| `RetainEvents` / `Events` | `retainEvents` / `events` |
| `Write` / `WritePhase` / `Leave` / `Abort` | `write` / `writePhase` / `leave` / `abort` |

`OpenSlice`, `Write`, `WritePhase`, `Join`, `Ingest`, `HelloFrame`, `Lanes`, `Compact`, and `ResumeWire` return `error`. `ResumeState()` is the spine. `ResumeStateAt(path)` is a slice. `ResumeWire(fromSeq, path)` takes a path and a nil parent. The code is `(*seat.Error).Code`. Soft results, including `SEAT_ROOT_MISMATCH`, go to `Options.OnSeatError` and are not returned from `Ingest`. There is no `Subscribe`, `Parallel`, `Read`, or `LineLimit`. `TransportDown` and `TransportUp` take no id.

## Verification

```bash
cd xaiop-sdk/go && go test ./...
cd xaiop-sdk/conformance && npm run golden:go   # Node↔Go · 60 product cases
cd xaiop-sdk/conformance && npm run core-wire   # Python↔Go · 152 STRICT cases
```

English Node API remains the narrative reference: [../nodejs/API.md](../nodejs/API.md).
