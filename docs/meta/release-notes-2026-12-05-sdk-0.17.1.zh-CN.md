# 发行说明 — SDK 0.17.1（2026-12-05）

[English](release-notes-2026-12-05-sdk-0.17.1.md) · [简体中文](release-notes-2026-12-05-sdk-0.17.1.zh-CN.md)

| 字段 | 值 |
| --- | --- |
| SDK | **0.17.1**（Node · Java · Python · Go） |
| 协议 | **0.7.0** Frozen |
| 类型 | 小版本 — 决定钩子、内存开关、缓冲水位；不改线文 |
| 登记处 | 尚未上架。已发布的 **0.17.0** 保持不变 |

## 摘要

字节扫描在长正文上的重复扫描已收成单次前移。消费端可以在三个时机自己决定：一段正文反转义之后、一行写入树之前、这一行即将报错时。事件日志在每次调用后不再留存，路径订阅可以跳过兄弟子树。接收缓冲越过水位时通知调用方一次。

## 决定钩子

没人注册时，事件序列与 **0.17.0** 相同。`structure` / `guess` 仍是原来的恢复策略；也可以从钩子里点名调用。

| 语言 | 注册 | 丢掉 | 保持 | 改写 |
| --- | --- | --- | --- | --- |
| Node | `onDecide(fn)` | `null` | `undefined` | `string` |
| Java | `onDecide(fn)` | `Decide.DROP` | `null` | `String` |
| Python | `on_decide(fn)` | `DROP` | `None` | `str` |
| Go | `OnDecide(fn)` | `DecideDrop` | `nil` | `string` |

`when` 为 `"text"`、`"line"` 或 `"error"`。错误时机还可以返回 `decideStructure` / `decideGuess`（Java `Decide.structure` / `Decide.guess`，Go `DecideStructure` / `DecideGuess`）。

Node、Java、Python、Go 的 `XaiopStream` 和 WebSocket 连接都能挂同一个钩子。要在第一字节之前注册，或放进构造 / `connect` 选项 `decide`。钩子先看到原始分块，再把决定后的行交给控制层。

## 内存

`push` 和 `finish` 仍返回这一次的事件。解析器随后从 `events` 里丢掉它们，除非打开留存。

| 语言 | 留下日志 | 订阅一条路径 | 保留全部子树 |
| --- | --- | --- | --- |
| Node | `retainEvents: true` 或 `retainEventsLog()` | `watch(path)` | `watchAll()` |
| Java | `retainEvents()` | `watch(path)` | `watchAll()` |
| Python | `retain_events=True` 或 `retain_events_log()` | `watch(path)` | `watch_all()` |
| Go | `RetainEvents()` | `Watch(path)` | `WatchAll()` |

`XaiopSink.on` 会订阅那条路径。`onEvent` 保留整棵文档。一条订阅覆盖它的祖先和后代。没被订阅的兄弟子树不写入树，也不发出正文事件。回调仍是精确匹配。没有订阅时，返回的这一批事件和最终的树与全量解析相同。

## 缓冲水位

checkpoint 引擎、Stream、WebSocket 会话上的 `budget(n)` 设定接收缓冲长度。`bufferStats().length` 从小于 `n` 变成大于等于 `n` 时，`onBudget` 跑一次；长度回到 `n` 以下并再次越过后，才会再通知。参数就是这份 `bufferStats()`。返回值被忽略。要丢掉已提交前缀，在钩子里调用 `compactCommitted()`。引擎不会自己 compact。

## 行与树的上限

`lineLimit` 是当前正文值已经解开的长度。`treeLimit` 是送进可寻址树的字符数：结构行按行长计，正文按键长加值长计，同一路径再次写入会换掉该路径的正文计数。`.` 不计入。越过时 `onLimit` 通知一次，带上 `kind`（`"line"` 或 `"tree"`）、`length`、`limit` 和 `paths`。返回值被忽略。`walk` 没有树，`treeLimit` 保持安静。没被订阅的兄弟子树不计入。Stream 和 WebSocket 把同一对上限转到 checkpoint 引擎；那里的当前行按这一物理行的原始正文计。

| 语言 | 上限 | 通知 |
| --- | --- | --- |
| Node | `budget(n)` 或 `budget` | `onBudget(fn)` |
| Java | `budget(n)` | `onBudget(fn)` |
| Python | `budget(n)` 或 `budget` | `on_budget(fn)` |
| Go | `Budget(n)` 或 `Budget` | `OnBudget(fn)` |

## 验证

```bash
cd xaiop-sdk/nodejs && npm test
cd ../python && python -m pytest
cd ../java && mvn -q test
cd ../go && go test ./...
```
