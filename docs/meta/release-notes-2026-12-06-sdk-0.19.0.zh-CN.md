# 发行说明 — SDK 0.19.0（2026-12-06）

[English](release-notes-2026-12-06-sdk-0.19.0.md) · [简体中文](release-notes-2026-12-06-sdk-0.19.0.zh-CN.md)

| | |
| --- | --- |
| SDK | **0.19.0**（Node · Java · Python · Go，本树） |
| 协议 | **0.8.0** Frozen |
| 登记处 | npm `@xuan0104/xaiop@0.19.0` · Maven `io.github.aboutuip:xaiop:0.19.0` · PyPI `xaiop` 0.19.0 · Go `xaiop-sdk/go/v0.19.0` |

本树实现协议包 0.8.0 Frozen。0.7.0 Frozen 的正文不改。0.18.0 的解析结果和默认编码不改。

协议文档在 [../protocol-0.8/README.zh-CN.md](../protocol-0.8/README.zh-CN.md)。新增的光标行是 `+n`、`>'addr`、无冒号的 `'addr value`、`~src>>dst`、`^src>>dst`、`%old>new`、`?-1`、`?a..b`、`?'addr`，以及路径段 `>?n`、`>'addr`。`+n` 只插入空对象。目标对象键已存在时移动和复制失败，不覆盖。元素地址不进入物化 JSON。`:'item value` 仍是字符串。

四端都提供底层编译和封装入口。Node 是 `compileOps`、`compileStatement`、`compileChanges`、`encodeAbsolute`。Java 是 `Ops.compile`、`Ops.compileStatement`、`Ops.compileChanges`、`Encode.encodeAbsolute`。Python 是 `compile_ops`、`compile_statement`、`compile_changes`、`encode_absolute`。Go 是 `CompileOps`、`CompileStatement`、`CompileChanges`、`EncodeAbsolute`。浏览器跟随 Node core，不另写算子。默认 `encode` 仍不发出这些新行。

夹具：`xaiop-sdk/conformance/protocol-0.8/cases.json`。0.7 语料仍在 `core-wire/cases.json`。其中 `parse_error.array.select.neg` 的线文仍是 `?-1`，0.19 解析器按 0.8 接受它，物化为 `{ "n": ["a"] }`。
