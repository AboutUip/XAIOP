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
| `NewXaiopSelector` | [按相位订阅精确路径](#xaiopselector) |
| `NewXaiopByteParser` / `NewXaiopByteParserRecover` / `NewXaiopSink` / `NewXaiopSinkRecover` | 消费端字节扫描。事件序列与 Node [§3.4](../nodejs/API.zh-CN.md#34-xaiopbyteparser--xaiopsink) 相同。`Push` / `Finish` 返回这一批后丢掉，除非 `RetainEvents`。checkpoint 的 `Budget` / `OnBudget` 在接收缓冲长度越过该上限时通知一次。`Watch` 跳过兄弟子树；`On` 订阅自己的路径；`WatchAll` / `OnEvent` 保留整份文档。`OnHooks` 另收作废和紧随的 `recover`；`OnEvent` 原样转发事件。`walk` 没有树；`addressable` 且 `recover` 为 `"off"` 时 `Value` 与 `Parse` 一致。`!` 广播的命中按对象键名排序 |
| `MergeJSON` / `Engine` | 离线合并 / 存储。overlay **单独** parse；`@` + `:value` 追加走 `LiveParser` / 拼接 parse，不是 inject |
| `PhaseEncodeJSON` / `PhaseEncodeKeyValue` | 相位推送 |

<a id="xaiopselector"></a>

### `XaiopSelector`：按相位选择订阅

在第一次非空输入前注册路径。每个 `.` 提交一个相位；`Finish` 提交剩余未结束的相位并关闭选择器，末尾已有 `.` 时不重复交付。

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

- `SelectorPath` 由对象键 `string` 和非负 `int` 数组下标组成，`"1"` 和 `1` 不同。空路径或 `nil` 订阅根；片段根交付其键值对象。订阅容器时收到独立的完整 `map[string]any` 或 `[]any` 快照。数字沿用 Go 解析器的 `int64` / `float64` 表示；`nil` 表示存在的 `null`。
- `Push(string)`、`PushBytes([]byte)` 均接受任意 UTF-8 字节分片、初始 BOM 和 LF、CRLF 或 CR。同一条流只使用一种入口。包含非法 UTF-8 的 16 KiB 校验块不交付其中的有效前缀。输入只接收文档，需事先拆出传输帧。
- 每相按注册顺序同步回调，带从 1 开始的 `Phase`、`Line`，独立复制的 `Path` 以及 `Boundary`（`"dot"` 或 `"eof"`）。同一相位最后写入有效；存在的值即使未变也会再次交付。此前通过输入类型检查的路径消失时触发一次 `OnMissing`。调用应串行，回调不得重入选择器。
- `Type` 在不转换值的情况下校验原值。支持 `array<object<id:int>>` 等类型表达式、`types.TYPE` 项、以及 `[]any` / `[]string` 非空联合。`number` 匹配有限数，`boolean` 等于 `bool`；`int` 匹配安全整数，`float` 匹配其他有限数。`Map` 在类型及常量检查后执行；必填的 `OnValue` 收到映射结果或原值。
- `Take: "first"` 在首次成功交付后结束订阅。`Constant: "verify"` 保留首次通过输入校验的原值，并在后续变化或消失时报错；对象按键和值递归比较，数组按顺序比较。这两个选项不能同时指定。
- 回调返回错误或 panic 时生成 `*xaiop.SelectorError`，`Code` 为 `handler`，可通过 `Unwrap` 取得 `Cause`。`OnError` 返回 `nil` 可以处理 `type`、`constant`、`handler` 并继续交付。线语法错误是 `*xaiop.SyntaxError`；选择器的线错误或生命周期错误码为 `unsupported-operator`、`utf8`、`busy` 和 `closed`。线错误和未处理的交付错误关闭选择器，已经交付的结果仍有效。

默认 `Operators: "all"` 使用 Go 的完整 STRICT 0.8 实时执行器，保留通用算子可访问的树，只复制需要交付的子树。`Operators: "data"` 接受 `>`、`-`、`>name`、`>name-`、`>a>b`、`<`、`<name`、`.`、`#…`、`key:value`、`:value` 和普通键段 `@path`；`@` 可以重入具名数组并继续追加。带下标或地址的 `@`、选择、广播、删除、插入、移动、复制、改名和具名元素地址要求 `all`；`%a:1` 等带冒号的 Content 仍然是普通数据。两种模式的 `SymbolKeys` 均沿用核心解析器设置。

有多个可能命中的模糊定位 `=` 沿用 Go 执行器的命中顺序，可能与 Node 的对象键顺序不同。需要跨 SDK 精确定位时使用 `@` 完整路径。

数据模式预编译路径，只保留游标、具名容器形状、原始数组下标和订阅需要的正文。未订阅值仍校验 UTF-8 和 Content 转义，不缓冲整行、不定型也不物化无关子树；`first` 订阅完成后会释放不再使用的正文。订阅根或大型容器需要保留其完整子树。可在 Go 模块目录运行共享语料和基准：

```bash
go test ./xaiop -run '^TestSelector'
go test ./xaiop -run '^$' -bench '^BenchmarkSelectorSparse$' -benchmem
```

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
