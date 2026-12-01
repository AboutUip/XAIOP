# 发行说明 — SDK 0.17.0（2026-12-02）

[English](release-notes-2026-12-02-sdk-0.17.0.md) · [简体中文](release-notes-2026-12-02-sdk-0.17.0.zh-CN.md)

| 字段 | 值 |
| --- | --- |
| SDK | **0.17.0**（Node · Java · Python · Go） |
| 协议 | **0.7.0** Frozen（2026-11-20 封存；不是协议升级） |
| 类型 | 产品切分 — 增加消费端 API |
| npm | [`@xuan0104/xaiop@0.17.0`](https://www.npmjs.com/package/@xuan0104/xaiop)（旧作用域 `@bylan280/xaiop` 停在 **0.15.1**，协议 0.6.0） |
| Maven Central | [`io.github.aboutuip:xaiop:0.17.0`](https://central.sonatype.com/artifact/io.github.aboutuip/xaiop/0.17.0) |
| PyPI | [`xaiop` 0.17.0](https://pypi.org/project/xaiop/0.17.0/) |
| Go | [`github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.17.0`](https://pkg.go.dev/github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.17.0) |

## 摘要

**0.16.0** 是 2026-08-27 的树，没有上架。**0.17.0** 保留那一套线文能力，并加上字节扫描。协议包 **0.7.0** 已封存。已发布的 **0.15.1** 仍是协议 **0.6.0**，不原地改写（`META-VER`）。

## 变更

- **字节扫描：** `XaiopByteParser` / `XaiopSink`（Go：`NewXaiopByteParser` / `NewXaiopSink`）。已封存线文不变。结构行在物理换行处提交。第一个冒号之后的 Content 字节可以在换行前送达；类型化仍等到换行。
- **`walk`：** 只保留键栈。行首 `= @ ! ? &` 立即失败。不建树。
- **`addressable`：** 每行完成后送进现有解析器。恢复关闭时，值与 `parse` 一致。
- **联合语料：** `xaiop-sdk/conformance/byte-parse/cases.json`。
- **登记处：** npm `@xuan0104/xaiop@0.17.0`、Maven Central `io.github.aboutuip:xaiop:0.17.0`、PyPI `xaiop` 0.17.0、Go 标签 `xaiop-sdk/go/v0.17.0`。新 npm 账号不能发布旧作用域。

## 验证

```bash
cd xaiop-sdk/nodejs && npm test
cd ../python && python -m pytest
cd ../java && mvn -q test
cd ../go && go test ./...
```
