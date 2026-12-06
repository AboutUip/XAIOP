# SDK Documentation

[English](README.md) · [简体中文](README.zh-CN.md)

Official **SDK** docs. Wire grammar: [../protocol/](../protocol/) (protocol-only).  
Model output & streaming transport: [../practice/](../practice/).  
Architecture: [../SEPARATION.md](../SEPARATION.md).  
**Product catalog (optional):** [behavioral-contract.md](behavioral-contract.md) (protocol conformant ≠ official SDK equivalent).

| Stack | Status | Docs |
| --- | --- | --- |
| [Node.js](nodejs/) | **Primary / official focus** — this tree **0.19.0** ↔ protocol **0.8.0** Frozen. npm **`@xuan0104/xaiop@0.19.0`** (protocol **0.8.0** Frozen). Previous scope **`@bylan280/xaiop@0.15.1`** | **[API.md](nodejs/API.md)** (primary) · [notes/](nodejs/notes/) · [performance](nodejs/notes/performance.md) |
| [Java](java/) | **Official** — this tree `io.github.aboutuip:xaiop` **0.19.0** ↔ protocol **0.8.0** Frozen. Central serves **0.19.0**. Packages `io.xaiop.*` | **[API.md](java/API.md)** · [Guide](java/README.md#install) · [ALIGNMENT.md](java/ALIGNMENT.md) |
| [Python](python/) | **Official** — this tree `xaiop` **0.19.0** ↔ protocol **0.8.0** Frozen. PyPI serves **0.19.0** | **[API.md](python/API.md)** · [Guide](python/README.md) · [ALIGNMENT.md](python/ALIGNMENT.md) |
| [Go](go/) | **Official** — this tree `github.com/AboutUip/XAIOP/xaiop-sdk/go` **0.19.0** ↔ protocol **0.8.0** Frozen. The module tag is **v0.19.0** | **[API.md](go/API.md)** · [Guide](go/README.md#install) · [ALIGNMENT](go/ALIGNMENT.md) |

**Stage timing (all runtimes):** [../performance.md](../performance.md) · harness [`../../xaiop-sdk/timing/`](../../xaiop-sdk/timing/) · [2026-08-09 extreme-perf notes](../meta/release-notes-2026-08-09-sdk-extreme-perf-internal.md).

Cross-stack: [behavioral-contract.md](behavioral-contract.md) · [notes/](notes/)

Code: [../../xaiop-sdk/](../../xaiop-sdk/)
