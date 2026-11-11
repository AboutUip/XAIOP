# 论文

[English](README.md) · [简体中文](README.zh-CN.md)

XAIOP 相关的研究文稿。论文是**参考性（informative）**研究产物：它们描述、评估并定位协议，但**不定义**协议。规范性来源仍是 [protocol/](../protocol/README.zh-CN.md) 与 [meta/releases.zh-CN.md](../meta/releases.zh-CN.md) 中已封存的协议包。

| 论文 | 语言 | 范围 |
| --- | --- | --- |
| [XAIOP：面向双向真流式结构化数据传输的游标构造线协议——设计、实现与评估](xaiop-cursor-construction-wire.zh-CN.md) | 简体中文（文稿原文） | 协议设计与实现、五方案评估、寻址与修订成本、WebSocket 双向会话、截断恢复、封存的 LLM 结构化输出实验 |
| [English summary](xaiop-cursor-construction-wire.md) | English | 英文摘要、章节导览、关键测量一览与引用信息 |

## 说明

- **文稿原文**为中文全文；英文页是摘要与导航入口。
- 论文引用的插图存放在 [`media/`](media/)。
- 论文以协议 **0.6.0 Frozen** 为研究对象，语法工作线为 **0.7.0 Draft**，实现基线为 **SDK 0.16.0**。登记处版本可能滞后于仓库 tip，见[发布索引](../meta/releases.zh-CN.md)。
- 附录 C 引用的基准原始数据产生于作者的 `research/` 工作目录，不包含在本文档树内。

## 相关阅读

- [引言](../overview/introduction.zh-CN.md) · [设计原则](../overview/design-principles.zh-CN.md) · [隔离说明](../SEPARATION.zh-CN.md)
- [协议语法](../protocol/syntax.zh-CN.md) · [流式语义](../protocol/streaming.zh-CN.md)
- [SDK 总览](../sdk/README.zh-CN.md) · [性能数据](../performance.zh-CN.md)
- [发布索引](../meta/releases.zh-CN.md) · [状态与版本](../meta/status-and-versioning.zh-CN.md)
