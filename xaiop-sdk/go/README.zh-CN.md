# XAIOP Go SDK

官方 Go 产品端口（模块 **0.17.0**，协议 **0.7.0** Frozen）。

指南：[../../docs/sdk/go/README.zh-CN.md](../../docs/sdk/go/README.zh-CN.md) · [ALIGNMENT](../../docs/sdk/go/ALIGNMENT.zh-CN.md) · [API](../../docs/sdk/go/API.zh-CN.md)

本源码提供 [`XaiopSelector`](../../docs/sdk/go/API.zh-CN.md#xaiopselector) 按相位选择订阅，并支持显式开启稀疏数据模式。

| 项 | 状态 |
| --- | --- |
| `ProtocolVersion` | **0.7.0** |
| `SDKVersion` | **0.17.0** |
| 产品面 | 与 Node tip **已对齐**（无 browser） |
| 验证 | `go test ./...` · `golden:go`（**60**）· `core-wire`（**152**）· fuzz · `bench:go` · `bench:go:json-gate` |

计时枢纽：[../../docs/performance.zh-CN.md](../../docs/performance.zh-CN.md)。极限性能 tip（**2026-08-09**）：[../../docs/meta/release-notes-2026-08-09-sdk-extreme-perf-internal.zh-CN.md](../../docs/meta/release-notes-2026-08-09-sdk-extreme-perf-internal.zh-CN.md)。

```bash
cd xaiop-sdk/go && go test ./...
cd ../conformance && npm run golden:go && npm run core-wire
```
