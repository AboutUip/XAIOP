# Release notes — SDK 0.19.0 (2026-12-06)

[English](release-notes-2026-12-06-sdk-0.19.0.md) · [简体中文](release-notes-2026-12-06-sdk-0.19.0.zh-CN.md)

| | |
| --- | --- |
| SDK | **0.19.0** (Node · Java · Python · Go, this tree) |
| Protocol | **0.8.0** Frozen |
| Registries | npm `@xuan0104/xaiop@0.19.0` · Maven `io.github.aboutuip:xaiop:0.19.0` · PyPI `xaiop` 0.19.0 · Go `xaiop-sdk/go/v0.19.0` |

This tree implements protocol package 0.8.0 Frozen. The Frozen 0.7.0 text is unchanged. SDK 0.18.0 parse results and default encoding are unchanged.

Protocol text: [../protocol-0.8/README.md](../protocol-0.8/README.md). New cursor lines are `+n`, `>'addr`, colon-free `'addr value`, `~src>>dst`, `^src>>dst`, `%old>new`, `?-1`, `?a..b`, `?'addr`, and path segments `>?n` and `>'addr`. `+n` inserts only an empty object. Move and copy fail when the destination object key already exists. Element addresses are not part of materialized JSON. `:'item value` remains a string.

All four SDKs expose a low-level compiler and the statement and change facades. Node: `compileOps`, `compileStatement`, `compileChanges`, `encodeAbsolute`. Java: `Ops.compile`, `Ops.compileStatement`, `Ops.compileChanges`, `Encode.encodeAbsolute`. Python: `compile_ops`, `compile_statement`, `compile_changes`, `encode_absolute`. Go: `CompileOps`, `CompileStatement`, `CompileChanges`, `EncodeAbsolute`. The browser follows Node core. Default `encode` still does not emit these new lines.

Fixtures: `xaiop-sdk/conformance/protocol-0.8/cases.json`. The 0.7 corpus stays in `core-wire/cases.json`. The wire of `parse_error.array.select.neg` is still `?-1`. A 0.19 parser accepts it and materializes `{ "n": ["a"] }`.
