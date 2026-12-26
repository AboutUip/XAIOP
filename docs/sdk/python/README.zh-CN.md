# XAIOP Python SDK

[English](README.md) · [简体中文](README.zh-CN.md)

| 字段 | 值 |
| --- | --- |
| 包名 | `xaiop` |
| 轨道 | **官方产品 SDK** |
| 协议 | **0.7.0** Frozen（`PROTOCOL_VERSION`） |
| SDK | `0.19.0`（`SDK_VERSION`） |
| 代码 | [../../../xaiop-sdk/python/](../../../xaiop-sdk/python/) |
| **API 参考** | **[API.zh-CN.md](API.zh-CN.md)**（权威表面） |
| 对等 | **[ALIGNMENT.zh-CN.md](ALIGNMENT.zh-CN.md)** |

官方端口对齐 Node `xaiop` **0.19.0** 产品面（无 browser）。线文协议为 **0.8.0** Frozen。

完整 Python API（parse / encode / engine / stream / WS / control / types）见 **[API.zh-CN.md](API.zh-CN.md)**。

## 状态

**0.19.0** 已上 [PyPI](https://pypi.org/project/xaiop/0.19.0/)。产品面在可观察语义层面与 Node **0.19.0** 对齐（见 [ALIGNMENT.zh-CN.md](ALIGNMENT.zh-CN.md)）。

## 公共 API（节选）

```python
from xaiop import (
    parse_sync, encode_sync, LiveParser, XaiopByteParser, XaiopSink, materialize,
    XaiopSelector,
    XaiopEngine, DotCheckpointEngine, XaiopStream, XaiopWs,
    CompatPolicy, TypeRegistry, AnnotationSpan,
)
```

用 [`XaiopSelector`](API.zh-CN.md#xaiopselector) 在相位边界订阅精确的文档路径。

可选 extras：`pip install "xaiop[http,ws]"`（`httpx`、`websockets`）。

## 验证

```bash
cd xaiop-sdk/python
python -m pip install -e ".[dev,http,ws]"
pytest
```

`tests/` 下约 **487** 单测。对等矩阵：[ALIGNMENT.zh-CN.md](ALIGNMENT.zh-CN.md)。

## Golden / CI

```bash
cd xaiop-sdk/conformance && npm run golden:python
```

Node↔Python 黄金 **60** 例。CI 任务：`.github/workflows/ci.yml` 中的 `python`、`golden-python`。

## 计时

[`xaiop-sdk/timing`](../../../xaiop-sdk/timing/) — `npm run bench:python` · `bench:python:json-gate`。枢纽：[../../performance.zh-CN.md](../../performance.zh-CN.md)。极限性能 tip（**2026-08-09**）：[../../meta/release-notes-2026-08-09-sdk-extreme-perf-internal.zh-CN.md](../../meta/release-notes-2026-08-09-sdk-extreme-perf-internal.zh-CN.md)。
