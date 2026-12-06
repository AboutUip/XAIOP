# XAIOP Go SDK API

[English](API.md) · [简体中文](API.zh-CN.md)

| 字段 | 值 |
| --- | --- |
| 模块 | `github.com/AboutUip/XAIOP/xaiop-sdk/go` |
| SDK | **0.19.0**（本树）。模块标签是 **v0.19.0** |
| 协议 | **0.8.0** Frozen（本树）。登记处协议是 **0.8.0** Frozen |
| 安装 | `go get github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.18.0` · [pkg.go.dev@v0.18.0](https://pkg.go.dev/github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.18.0) |
| 对等 | [ALIGNMENT.zh-CN.md](ALIGNMENT.zh-CN.md) |

## 生成器

`CompileOps`、`CompileStatement`、`CompileChanges`、`EncodeAbsolute`。默认 `encode` 不发出新算子。按下标插入标量或数组是编译错误。元素地址不进入物化 JSON。

```go
import "github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop"
```

## 核心

| API | 说明 |
| --- | --- |
| `ProtocolVersion` / `SDKVersion` | `"0.7.0"` / `"0.18.0"` |
| `Parse` | 仅 STRICT |
| `ParseWithOptions` | Compat ×8（`compat.Resolve`）· `SymbolKeys` |
| `Encode` / `EncodeOptions` | 产品默认；ES 浮点线文。对应 Node `encodeSync`。**没有** `EncodeAsync`（CPU 绑定）。Label 安全 JSON 子集，不是完整 RFC 8259 键（`symbolKeys` 只逃逸行类首字符）。`ParseJSONPath` / `FormatJSONPath`：JSON 路径（`items[0]`）；线上 `@` 用 `>`（`@items>it_1`）。 |
| `LiveParser` | 增量 STRICT。`FeedLine` 吃完整逻辑行（`""` 语法错误）；encode 尾 `\n` 走 `FeedText` / `Parse`，不要 `strings.Split` 再喂最后一个空串 |
| `NewXaiopByteParser` / `NewXaiopByteParserRecover` / `NewXaiopSink` / `NewXaiopSinkRecover` | 消费端字节扫描。事件序列与 Node [§3.4](../nodejs/API.zh-CN.md#34-xaiopbyteparser--xaiopsink) 相同。`Push` / `Finish` 返回这一批后丢掉，除非 `RetainEvents`。checkpoint 的 `Budget` / `OnBudget` 在接收缓冲长度越过该上限时通知一次。`Watch` 跳过兄弟子树；`On` 订阅自己的路径；`WatchAll` / `OnEvent` 保留整份文档。`OnHooks` 另收作废和紧随的 `recover`；`OnEvent` 原样转发事件。`walk` 没有树；`addressable` 且 `recover` 为 `"off"` 时 `Value` 与 `Parse` 一致。`!` 广播的命中按对象键名排序 |
| `MergeJSON` / `Engine` | 离线合并 / 存储。overlay **单独** parse；`@` + `:value` 追加走 `LiveParser` / 拼接 parse，不是 inject |
| `PhaseEncodeJSON` / `PhaseEncodeKeyValue` | 相位推送 |

## 子包

| 包 | 职责 |
| --- | --- |
| `xaiop/compat` | CompatPolicy ×8 |
| `xaiop/stream` | Checkpoint · History · XaiopStream |
| `xaiop/control` | 控制根 `#!` |
| `xaiop/seat` | 可选 `NewSession` / 切片车道 / join（SDK 0.18.0） |
| `xaiop/types` | typeCheck / freeze |
| `xaiop/ws` | Listen / Connect |

## 座席

包 `xaiop/seat`，SDK **0.18.0**。协议保持 **0.7.0** Frozen。`NewSession` 的 `Options.Seats == false` 不广告 `xaiop/slice/v1`。可观察结果与 [Node §12](../nodejs/API.zh-CN.md#12-座席) 相同。叙述见 [../nodejs/notes/seats.zh-CN.md](../nodejs/notes/seats.zh-CN.md)。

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
| `Watch` / `Budget` / `OnBudget` / `TreeLimit` / `OnLimit` / `Compact` | 同一职责 |
| `RetainEvents` / `Events` | `retainEvents` / `events` |
| `Write` / `WritePhase` / `Leave` / `Abort` | `write` / `writePhase` / `leave` / `abort` |

`OpenSlice`、`Write`、`WritePhase`、`Join`、`Ingest`、`HelloFrame`、`Lanes`、`Compact`、`ResumeWire` 返回 `error`。`ResumeState()` 是骨架。`ResumeStateAt(path)` 是切片。`ResumeWire(fromSeq, path)` 只收 path，parent 为空。码是 `(*seat.Error).Code`。软结果，包括 `SEAT_ROOT_MISMATCH`，进 `Options.OnSeatError`，不从 `Ingest` 返回。没有 `Subscribe`、`Parallel`、`Read`、`LineLimit`。`TransportDown` 和 `TransportUp` 不带 id。

## 验证

```bash
cd xaiop-sdk/go && go test ./...
cd xaiop-sdk/conformance && npm run golden:go   # Node↔Go · 60 例
cd xaiop-sdk/conformance && npm run core-wire   # Python↔Go · 152 例
```

叙事参考仍以 Node API 为准：[../nodejs/API.zh-CN.md](../nodejs/API.zh-CN.md)。完整表见英文 [API.md](API.md)。
