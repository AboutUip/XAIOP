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
| `NewXaiopSelector` | [Exact-path subscriptions at phase boundaries](#xaiopselector) |
| `NewXaiopByteParser` / `NewXaiopByteParserRecover` / `NewXaiopSink` / `NewXaiopSinkRecover` | Consumer byte scan. Event sequences match Node [§3.4](../nodejs/API.md#34-xaiopbyteparser--xaiopsink). `Push` / `Finish` return the batch and then drop it unless `RetainEvents`. Checkpoint `Budget` / `OnBudget` notifies once when the receive buffer length crosses that limit. `Watch` skips sibling subtrees; `On` watches its path; `WatchAll` / `OnEvent` keep the document. `OnHooks` also receives cancel and the following `recover`. `OnEvent` forwards events unchanged. `walk` has no tree. With `addressable` and `recover` `"off"`, `Value` matches `Parse`. `!` broadcast hits are ordered by object key |
| `Materialize` / `MaterializeSnapshot` | Fragment → entries |
| `MergeJSON` / `MergeToJSON` / `MergeToXAIOP` | Offline merge. Overlay parsed **alone**; `@` + `:value` append is `LiveParser` / concat parse, not merge/inject |
| `Engine` | Upload / Get / InjectJSON / InjectXAIOP · CompatMode setters. Inject = merge, not live feed |
| `PhaseEncodeJSON` / `PhaseEncodeKeyValue` | Skeleton phase push |
| `AnnotationSpanKeep` | Span keep sentinel |
| `EncodeWireLabel` / `DecodeWireLabel` / `KeyNeedsSymbolEscape` | `symbolKeys` helpers |

<a id="xaiopselector"></a>

### `XaiopSelector`: phase subscriptions

Register exact paths before sending the first nonempty chunk. Each `.` publishes a phase. `Finish` commits any remaining phase and closes the selector; it does not repeat a trailing dot phase.

```go
selector, err := xaiop.NewXaiopSelector(xaiop.SelectorOptions{Operators: "data"})
if err != nil {
    return err
}
err = selector.Subscribe(xaiop.SelectorPath{"items", 1, "name"}, xaiop.SubscriptionOptions{
    Type: "string",
    Take: "first",
    OnValue: func(value any, ctx xaiop.SelectionContext) error {
        fmt.Println(ctx.Phase, value)
        return nil
    },
})
if err != nil {
    return err
}
if err := selector.Push(">\n>items-\nname:Draft\nname:Ada\n.\n"); err != nil {
    return err
}
return selector.Finish()
```

- `SelectorPath` uses `string` object keys and non-negative `int` array indexes (`"1"` and `1` differ). A nil or empty path selects the root; a fragment root is delivered as its entries. A container subscription receives a complete, isolated `map[string]any` or `[]any`. Numbers keep the Go parser's `int64` or `float64` representation, and `nil` is a present `null`.
- `Push(string)` and `PushBytes([]byte)` accept arbitrary UTF-8 byte splits, an initial BOM, and LF, CRLF, or CR. Use a single input method per stream. A 16 KiB UTF-8 validation block containing an invalid sequence does not publish its prefix. Feed document wire after removing any transport frames.
- Callbacks run synchronously in registration order, with 1-based `Phase` and `Line`, a copied `Path`, and `Boundary` (`"dot"` or `"eof"`). The last write in the phase wins. A present value is delivered again even if unchanged. `OnMissing` runs once when a previously present path disappears. A path that has never passed its input type check gives no missing event. Serialize calls and avoid reentering the selector from callbacks.
- `Type` checks the raw value without coercion. Use a type surface such as `array<object<id:int>>`, a `types.TYPE` entry, or a nonempty `[]any`/`[]string` union. `number` accepts finite numbers; `boolean` aliases `bool`. `int` requires a safe integer and `float` accepts other finite numbers. `Map` runs after type and constant checks; `OnValue` is required and receives the result.
- `Take: "first"` ends the subscription after its first successful delivery. `Constant: "verify"` retains the first raw value that passed input validation and reports later changes or disappearance. Objects compare recursively by key and arrays by order. The two options cannot be combined.
- A returned callback error or panic becomes a `*xaiop.SelectorError` with code `handler` and an unwrap-able `Cause`. `OnError` returning nil can handle `type`, `constant`, and `handler` errors and allow later delivery. Syntax errors are `*xaiop.SyntaxError`; wire or lifecycle selector codes are `unsupported-operator`, `utf8`, `busy`, and `closed`. Wire errors and unhandled delivery errors close the selector without undoing earlier deliveries.

`Operators: "all"` is the default and uses Go's full STRICT 0.8 live executor. It preserves the general-purpose tree so operators can reach unselected values, while only subscribed subtrees are copied for delivery. `Operators: "data"` accepts `>`, `-`, `>name`, `>name-`, `>a>b`, `<`, `<name`, `.`, `#…`, `key:value`, `:value`, and plain-key `@path`. `@` can reenter a named array for further appends. Typed `@` paths, selectors, broadcasts, deletion, insertion, move/copy, rename, and explicit element addresses require `all`; operator-shaped Content such as `%a:1` is still data. `SymbolKeys` follows the core parser in both modes.

Ambiguous fuzzy `=` lookups follow the Go executor's match order, which can differ from Node's object-key order. Use exact `@` paths when the destination must be the same across SDKs.

Data mode compiles path demand and keeps cursors, named container shape, original array indexes, and subscribed payloads. It validates UTF-8 and Content escapes even for skipped values, without buffering those whole lines, converting their values, or building their subtrees. Retiring a first-value subscription releases unused payload. Root subscriptions and large subscribed containers require their full subtree. Run the shared selector corpus and the Go benchmark from the module directory:

```bash
go test ./xaiop -run '^TestSelector'
go test ./xaiop -run '^$' -bench '^BenchmarkSelectorSparse$' -benchmem
```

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
