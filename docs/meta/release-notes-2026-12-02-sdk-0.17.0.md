# Release notes — SDK 0.17.0 (2026-12-02)

[English](release-notes-2026-12-02-sdk-0.17.0.md) · [简体中文](release-notes-2026-12-02-sdk-0.17.0.zh-CN.md)

| Field | Value |
| --- | --- |
| SDK | **0.17.0** (Node · Java · Python · Go) |
| Protocol | **0.7.0** Frozen (locked 2026-11-20; not a protocol bump) |
| Kind | Product cut — additive consumer API |
| npm | [`@xuan0104/xaiop@0.17.0`](https://www.npmjs.com/package/@xuan0104/xaiop) (previous scope `@bylan280/xaiop` stopped at **0.15.1**, protocol 0.6.0) |
| Maven Central | [`io.github.aboutuip:xaiop:0.17.0`](https://central.sonatype.com/artifact/io.github.aboutuip/xaiop/0.17.0) |
| PyPI | [`xaiop` 0.17.0](https://pypi.org/project/xaiop/0.17.0/) |
| Go | [`github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.17.0`](https://pkg.go.dev/github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.17.0) |

## Summary

**0.16.0** was the 2026-08-27 tree and was never published. **0.17.0** keeps that wire surface and adds byte scan. Protocol package **0.7.0** is Frozen. Published **0.15.1** packages stay protocol **0.6.0** and are not rewritten (`META-VER`).

## Changes

- **Byte scan:** `XaiopByteParser` / `XaiopSink` (Go: `NewXaiopByteParser` / `NewXaiopSink`). The sealed wire is unchanged. Structure lines commit at the physical newline. Content bytes after the first colon can be delivered before that newline; typing still waits for the newline.
- **`walk`:** key stack only. A line-start `= @ ! ? &` fails immediately. No tree.
- **`addressable`:** each finished line is fed to the existing parser. With recover off, the value matches `parse`.
- **Joint fixture:** `xaiop-sdk/conformance/byte-parse/cases.json`.
- **Registries:** npm `@xuan0104/xaiop@0.17.0`, Maven Central `io.github.aboutuip:xaiop:0.17.0`, PyPI `xaiop` 0.17.0, Go tag `xaiop-sdk/go/v0.17.0`. The old npm scope cannot be published from the new npm account.

## Verify

```bash
cd xaiop-sdk/nodejs && npm test
cd ../python && python -m pytest
cd ../java && mvn -q test
cd ../go && go test ./...
```
