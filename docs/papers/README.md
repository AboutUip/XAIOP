# Papers

[English](README.md) · [简体中文](README.zh-CN.md)

Research manuscripts about XAIOP. Papers are **informative** research artifacts: they describe, evaluate and contextualize the protocol, but they **do not** define it. Normative sources remain the sealed protocol packages under [protocol/](../protocol/README.md) and [meta/releases.md](../meta/releases.md).

| Paper | Language | Scope |
| --- | --- | --- |
| [XAIOP: A Cursor-Construction Wire Protocol for Bidirectional True-Streaming Structured Data — Design, Implementation and Evaluation](xaiop-cursor-construction-wire.md) | English summary · [简体中文全文](xaiop-cursor-construction-wire.zh-CN.md) | Protocol design and implementation, five-scheme evaluation, addressing/revision cost, bidirectional WebSocket sessions, truncation recovery, archived LLM structured-output experiment |
| [同篇论文中文全文](xaiop-cursor-construction-wire.zh-CN.md) | 简体中文（文稿原文） | 摘要、六章正文、参考文献、附录 A–C 与全部插图 |

## Notes

- The **manuscript of record** is the Chinese full text; the English page is a summary and navigation entry.
- Figures referenced by the paper are stored in [`media/`](media/).
- The paper cites protocol **0.6.0 Frozen** as its object of study, with the **0.7.0 Draft** syntax workline and **SDK 0.16.0** as the implementation baseline. Registry versions may lag the repository tip; see [releases](../meta/releases.md).
- Benchmark raw data referenced in Appendix C was produced in the author's `research/` workspace and is not part of this documentation tree.

## Related

- [Introduction](../overview/introduction.md) · [Design principles](../overview/design-principles.md) · [Separation](../SEPARATION.md)
- [Protocol syntax](../protocol/syntax.md) · [Streaming semantics](../protocol/streaming.md)
- [SDK overview](../sdk/README.md) · [Performance](../performance.md)
- [Releases](../meta/releases.md) · [Status and versioning](../meta/status-and-versioning.md)
