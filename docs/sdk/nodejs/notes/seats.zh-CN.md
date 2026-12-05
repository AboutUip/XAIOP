# 座席

[English](seats.md) · [简体中文](seats.zh-CN.md)

**协议**：0.7.0 Frozen。这篇是 SDK 行为，不增加线文文法。

**SDK**：工作树 0.18.0。登记处仍是 0.17.0。`seats` 默认关闭，关闭时不广告 `xaiop/slice/v1`。

一个会话是一棵父树。每条车道席位有自己的检查点引擎、自己的 `logSeq` 和自己的 path。子文档以席位为根。父引擎不重放子线文。席位接上之后，`session.value()` 在读取时把子树放到骨架 path 上。

## 构造

| | Node | Java | Python | Go |
| --- | --- | --- | --- | --- |
| 会话 | `new XaiopSession(opts)` | `new XaiopSession(opts)` | `XaiopSession(...)` | `seat.NewSession(opts)` |
| 开车道 | `openSlice` | `openSlice` | `open_slice` | `OpenSlice` |
| 骨架 | `session.spine` | `spine()` | `spine` | `Spine()` |
| 查找 | `seat(path)` | `seat(path)` | `seat(path)` | `Seat(path)` |
| 汇合 | `join({ paths, logSeq })` | `join(map)` | `join(paths, log_seq)` | `Join` |
| 出站线文 | `takeOutbound()` | `takeOutbound()` | `take_outbound()` | `TakeOutbound()` |

`mode` 默认 `"cross"`。`quantumLines` 和 `maxHoldLines` 默认 32。子切片的 role 是 `producer` 或 `consumer`。骨架可以保持 `duplex`。

## 切片帧

`#!xaiop/slice/v1` 的 op 有 `hello`、`seq`、`open`、`yield`、`ack`、`resume`、`snapshot`、`leave`、`abort`。未知字段忽略。未知 op 是 `SLICE_UNKNOWN_OP`，绑定不变。会话 hello 之前的切片帧是 `SLICE_NO_SESSION`。

`seq` 必须是上一个已接受 `logSeq + 1`。跳号是 `SLICE_SEQ_GAP`，这一相不应用。`yield` 不推进 `logSeq`。只有一条切片有数据时连续发送，不插入 yield。两条都有数据时按量子交替。

## 汇合与投影

席位三态（`absent` / `partial` / `steady`）和 join 三态（`pending` / `satisfied` / `failed`）是两台机器。每个点名席位的 `logSeq` 都不旧于 cut 时，join 拷下当时的已提交值并闩住。后面的相位不解开它。`logSeq` 为 0 是 `JOIN_CUT_INVALID`。

行首 `#name` 记下投影席位。这个名字不是 JSON 键。`#!` 不是投影。`openSlice({ path, mount: true })` 把这条 path 留给投影。相位关闭时，捕获到的键出现在父对象的这个名字下面。之后再在同一条 path 上开车道，是 `SEAT_PATH_CONFLICT`。投影离开时，这个挂上的键也去掉。

## 限额

`budget`、`lineLimit`、`treeLimit` 和它们的钩子按引擎计算。钩子返回值忽略。越过限额不中止席位，也不自动 compact。

设置了 `onDecide` 时，钩子在控制帧被剥开之前对这条 socket 的字节跑一次。丢掉的行到不了席位。席位引擎里不再决定第二次。

骨架上的 `@`、`=` 或具名 `>` 如果会写进已经接上的席位，这一行会被丢掉，席位报 `SEAT_SPINE_INTRUSION`。这一相里后面的骨架行仍然生效。指向席位内部的 `!` 是空操作，不报错。

绑定帧如果出现在一条还没换行的文档行中间，是 `SLICE_FRAME_SPLIT`。没写完的那一截被丢掉，只有当前绑定的席位被中止。

`ResumeWireLog` 的 `wiresAfter(fromSeq)` 仍然只回放骨架，并盖 `seq/v1`。带 `path` 的记录是另一条车道，回放时盖 `#!xaiop/slice/v1` 的 `seq`，不推动骨架游标。`getResumeState()` 不带身份时返回骨架。传入 path 时返回那一条切片。`setResumeLog` 只在发出 `.` 时记下这一相。`resumeWire(fromSeq, identity)` 回放该游标之后已关闭的相；停在 `yield` 的相会从第一行起，用一个 `seq` 整相再发。

切片在骨架点名之前就关闭时，保持 `partial` / `orphan`，仍然可以读。骨架后来在这条 path 上放了对象，席位变成 `steady`，`session.value()` 能看见子树。下一相不再出现的 `#` 投影回到 `absent` / `left`。父车道继续。

`transportDown()` 把交叉模式上的席位标成 `down`。分路席位仍是 `up`。席位状态和已经闩住的 join 不变。`transportUp()` 再把交叉席位标回 `up`。

已经接上的席位对象如果在骨架树里被换掉，会话报 `SEAT_SPAN_COVERS_GRAFT`，并把子对象装回去。席位仍是 `steady`。

父链如果成环，例如 `a` 的父是 `b`、`b` 的父是 `a`，报 `SLICE_PARENT_CYCLE`。第二个席位不会绑定。查找按每条席位的 path 走，父切片不必直接挂在骨架上。

骨架占位上已经有键时，`session.value()` 仍能看见这些键。同名键以子树为准。`seat.value()` 只有子树。空占位则换成子对象。

席位还活着时，更大的 epoch 是 `SLICE_HELLO_CONFLICT`，第一份绑定保留。`leave` 之后同一 epoch 接着编号，下一相是旧 `logSeq + 1`。`abort` 之后，更大的 epoch 从 `logSeq` 1 重新开始。

骨架删掉席位 path 后，席位变成 `partial` / `path-lost`，自己的值仍可读。对象占位配数组席位，或相反，保持 `partial` / `root-mismatch`，并报 `SEAT_ROOT_MISMATCH`。不会接上。同类型的空容器重新出现时，用原来的引擎和原来的 `logSeq` 接回，不重放子切片。

空对象或空数组占位会被采纳。之后子切片的写入出现在这一份对象或数组上。占位上已经有键时，它仍是壳：`value()` 在读取时用子键覆盖。

骨架的 `!` 同时命中席位外和席位内时，只写外面的命中。这一相里席位对象先被抬走，相结束再放回。命中全部在席位内时，这一相是空操作，席位保持原样。

只有 `.` 的相交付 `null`，join 认它。还没关闭的相不算。没有 `.` 的非空尾在 `finish()` 时分配一个 `logSeq`。空的 `#` 名报 `PROJECTION_NAME_EMPTY`。同一相里重复的名字报 `PROJECTION_NAME_DUP`，不建第二个席位。`quantumLines: 0` 时，两条切片都就绪仍会在 `maxHoldLines` 处 yield。

`snapshot` 只在 `resume` 之后播种。`seq` 必须等于那次 `fromSeq`，而且这条切片还没有关闭过相。序号不同是 `SLICE_RESUME_MISMATCH`，引擎不动。切片已经握着树时，后面的 `snapshot` 不替换它。

子切片的 hello 比父切片更早到时，子席位保持 `partial` / `parent-absent`，先不嫁接。父切片的 hello 到达并且这条链不成环之后，子席位变成 `hello`，可以嫁接。

写在另一层投影容器里面的 `#` 是嵌套投影席位。它的 parent path 是外层投影。`#` 行仍然不会变成 JSON 键。同一父、同一相里的重名报 `PROJECTION_NAME_DUP`。

超前的 ack 报 `SLICE_ACK_AHEAD`，游标留在原地。`seq/v1` 和切片 `seq` 盖同一相时报 `SLICE_SEQ_DOUBLE`，这一相只关闭一次。`compact` 丢掉已提交的线文，保留 `logSeq` 和活树。决定钩子丢掉 `.` 时，相保持打开。子席位里的 `&` 只删这一席位自己的键。

切片帧会留到对端 hello 带上 `xaiop/slice/v1` 之后才出现在线上。已经排好的行在那次 hello 之后的下一次 `takeOutbound` 发出。对端 hello 没有这个能力时，`openSlice` 失败，错误码是 `SLICE_PEER_CAPABILITY`，线上没有切片帧。骨架仍然接收普通文档行。

一次 `write` 以 `\r` 结束时，这一行先不发出，下一截才能决定后面是不是 `\n`。`\r\n` 算一行。值里的反斜杠加 `n` 不是换行，调度不会在那里让出。

`spine.watch(["keep"])` 的 path 从会话根算起。这时 `session.value()` 不再放进未被覆盖的席位，而 `seat.value()` 仍然是那一席位的完整树。`seat.watch(["m"])` 相对席位根，读这一席位时保留 `m`，略过它的兄弟键。

`socketBudget` 看的是 cross 这条 socket 收到的字节长度。长度越过上限时通知一次。席位自己的 `budget` 看的是这一席位引擎的接收缓冲。一边越过不会触发另一边。split 模式不用这条 socket 水位。

## 共享夹具

`xaiop-sdk/conformance/seat/cases.json` 是四端共用的座席夹具。Node、Java、Python、Go 都跑它。

## Annotation Span

会话上的 `annotationSpan` 登记到每一条车道引擎，入站 hello 创建的引擎也用这一组。`openSlice` 可以再为那一条切片追加处理器。按登记顺序调用，第一个不是 keep 的返回值生效。投影不是一次 Span 调用。

keep 在 Node 是 `undefined`，Java 是 `AnnotationSpan.KEEP`，Python 是 `AnnotationSpan.KEEP`，Go 是 `AnnotationSpanKeep`。线文保留。捕获到的键仍然逃逸 type check。投影的 `value()` 是这一相里那些键在父活对象上的指针，是同一批引用。

drop 在 Node 和 Java 是 `null`，Python 是 `None`，Go 是 `(nil, true)`。`#` 区域从树里去掉，这些键不逃逸。区域里不是嫁接的键消失。区域盖住已经接上的 graft 时，指针留着，会话报 `SEAT_SPAN_COVERS_GRAFT`，席位仍是 up。这一相没有体的纯投影变成 `absent` / `left`。父车道仍在。

返回对象、数组或 JSON 文本会 remount。逃逸路径是 remount 出来的键。对象里落在 graft 上的键被忽略，活指针留着。remount 会换掉已接上的 graft 时，先报 `SEAT_SPAN_COVERS_GRAFT`，再把子对象装回去。

外层 `#` 调用用户 Span 一次。内层 `#` 不再调用第二次。内层投影席位仍然在。它的 `value()` 是外层对象那些键上的指针，不是第二棵 checkpoint 树。

没有用户 Span 时，投影区域不进入 `typeCheckEscapePaths`。Span 保持线文时，逃逸集合与今天的 Annotation Span 相同。嫁接路径不会从逃逸集合里删掉。

点名了某个席位、尚未满足的 join，在该席位 leave 时失败，码是 `JOIN_SEAT_LEFT`。已经满足的 join，`result()` 不变。`close()` 时仍 pending 的 join 失败，码是 `JOIN_SESSION_CLOSED`。

cross 的 `yield` 不增加 `logSeq`。同一条尚未关闭的相，下一量子用 `op` `open` 续上。
