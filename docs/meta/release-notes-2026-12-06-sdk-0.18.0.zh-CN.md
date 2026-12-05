# 发行说明 — SDK 0.18.0（2026-12-06）

[English](release-notes-2026-12-06-sdk-0.18.0.md) · [简体中文](release-notes-2026-12-06-sdk-0.18.0.zh-CN.md)

| | |
| --- | --- |
| SDK | **0.18.0**（Node · Java · Python · Go） |
| 协议 | **0.7.0** Frozen |
| 登记处 | npm `@xuan0104/xaiop@0.18.0` · Maven Central `io.github.aboutuip:xaiop:0.18.0` · PyPI `xaiop` 0.18.0 · Go 标签 `xaiop-sdk/go/v0.18.0` |

可选座席。`XaiopSession` 默认 `seats: false`，不广告 `xaiop/slice/v1`。打开之后，一个会话可以绑定车道切片，用 `#!xaiop/slice/v1` 给每一相盖章，按 `logSeq` 汇合点名席位，并把 `#` 投影留在 JSON 树外面。交叉模式在多条切片都有数据时让出。只有一条有数据时不让出。水位和上限仍按引擎计算，返回值仍然忽略。

Go 的入口是 `seat.NewSession`。0.17.1 的决定钩子、事件日志默认丢弃、路径订阅、缓冲水位、行上限和树上限保持原样。

夹具：`xaiop-sdk/conformance/seat/cases.json`。笔记：[../sdk/nodejs/notes/seats.zh-CN.md](../sdk/nodejs/notes/seats.zh-CN.md)。
