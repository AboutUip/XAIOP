# XAIOP

<p align="center">
  <img src="resources/xaiop-mark.svg" width="96" height="96" alt="XAIOP 标识" />
</p>

<p align="center">
  <strong>一种按行流式传输的线协议：一步一步用游标构造结构化数据。</strong><br/>
  <sub>写者移动游标，程序持有整棵树并物化为 JSON —— 包括流到一半的相位。</sub>
</p>

<p align="center">
  <a href="docs/protocol-0.8/"><img alt="协议 0.8.0 Frozen" src="https://img.shields.io/badge/protocol-0.8.0_Frozen-14b8a6?style=flat-square&labelColor=0b1220" /></a>
  <a href="docs/meta/releases.zh-CN.md"><img alt="SDK 0.19.0" src="https://img.shields.io/badge/SDK-0.19.0-22c55e?style=flat-square&labelColor=0b1220" /></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-38bdf8?style=flat-square&labelColor=0b1220" /></a>
  <a href="docs/"><img alt="文档索引" src="https://img.shields.io/badge/docs-index-64748b?style=flat-square&labelColor=0b1220" /></a>
</p>

<p align="center"><a href="README.md">English</a> · 简体中文</p>

---

## 30 秒看懂 XAIOP

写者不必一次性吐出全局正确的 JSON 整树。它只需要按行发出**游标构造步骤**，由 SDK 物化出 JSON。

```text
>
>meta
name:demo
version:1
.
>tags-
:alpha
:beta
.
>users-
>
id:1
name:alice
<
```

物化为：

```json
{
  "meta": { "name": "demo", "version": 1 },
  "tags": ["alpha", "beta"],
  "users": [{ "id": 1, "name": "alice" }]
}
```

| 行 | 含义 |
| --- | --- |
| `>` / `>name` / `>name-` | 进入对象 / 具名子节点 / 具名数组 |
| `<` | 回退一层 |
| `key:value` / `:value` | 一个属性 / 一个数组元素 |
| `.` | 游标重置回根 —— 同时结束一个流式相位 |

完整样例：[complex.xaiop](docs/examples/complex.xaiop) → [complex.expected.json](docs/examples/complex.expected.json)

## 为什么不直接写 JSON

| 一次性完整结构 | 游标构造 |
| --- | --- |
| 写者要在整篇文档上配对括号、记账深度 | 每一行都是局部的下一步，没有东西需要配对 |
| 长输出变成记忆考验 | 长输出只是一串小步骤 |
| 半成品通常不可消费 | `.` 相位在流中途就可消费 |
| 尾部写坏可能让整篇作废 | 解析是确定性的 —— 默认不静默修复 |

写者可以是任何东西：程序、`encode` 工具链、WebSocket 推送，也可以是模型。

## 四个入口

| 你是… | 去 |
| --- | --- |
| 要实现或审查这条线协议 | [1. 协议](#protocol) |
| 要基于 SDK 做应用 | [2. SDK](#sdk) |
| 想找一个今天就能用的场景 | [3. 场景](#scenarios) |
| 想评估这套设计或了解历史 | [4. 研究与历史](#research) |

---

<a id="protocol"></a>

## 1. 协议（给实现者）

**当前包：0.8.0 Frozen**，封存于 2026-12-06。

| 文档 | 决定什么 |
| --- | --- |
| [protocol-0.8/syntax.zh-CN.md](docs/protocol-0.8/syntax.zh-CN.md) | 一行是什么 |
| [protocol-0.8/hierarchy.zh-CN.md](docs/protocol-0.8/hierarchy.zh-CN.md) | 树、游标、路径片段、元素地址 |

0.8.0 不改写 0.7.0。0.7.0 的封存文本仍在 [docs/protocol/](docs/protocol/)，Content 类型、行结束与流式语义保持 0.7.0 的封存含义。0.8.0 新增的是一组**封闭**的游标算子 —— 封存不再增加任何算子：

| 行 | 效果 |
| --- | --- |
| `+n`、`+n'addr` | 在索引 `n` 处插入一个空对象 |
| `>'addr` | 在数组末尾追加空对象，并绑定元素地址 |
| `'addr value` | 在数组末尾追加标量，并绑定元素地址 |
| `~src>>dst` | 按绝对路径移动一个值 |
| `^src>>dst` | 按绝对路径深拷贝一个值 |
| `%old>new` | 重命名当前对象上的键 |
| `?-1` | 进入最后一个元素（唯一允许的负索引） |
| `?a..b` | 闭区间索引，广播 |
| `?'addr` | 进入绑定了该地址的元素 |

元素地址只存在于解析器内存中 —— 永远不会出现在物化出的 JSON 里。

动手实现前值得知道的几条规则：

- 解析器**不**被要求修复或猜测非法输入；默认没有静默修复。
- 算子的检查一旦通过，之后的失败不会回滚该行已经写入的内容。
- 一致性声明必须写明包版本 —— 「符合 XAIOP 协议包 0.8.0（Frozen）」，而不是「最新的 Frozen」。

延伸：[XAIOP 是什么](docs/overview/introduction.zh-CN.md) · [设计原则](docs/overview/design-principles.zh-CN.md) · [术语表](docs/terminology/glossary.zh-CN.md) · [需求](docs/requirements/functional-requirements.zh-CN.md) · [一致性](docs/conformance/conformance.zh-CN.md) · [权威链](docs/SEPARATION.zh-CN.md)

<a id="sdk"></a>

## 2. SDK（给应用开发者）

本仓库为四种运行时提供 **0.19.0**，均实现协议 **0.8.0 Frozen**。Node.js 是主要参考实现；Java、Python、Go 在可观察语义层面对齐。仓库外发布状态见 [docs/meta/releases.zh-CN.md](docs/meta/releases.zh-CN.md)。

| 运行时 | 安装 | 包 |
| --- | --- | --- |
| Node.js ≥ 18 | `npm install @xuan0104/xaiop` | [npm](https://www.npmjs.com/package/@xuan0104/xaiop) |
| Java | `io.github.aboutuip:xaiop:0.19.0` | [Maven Central](https://central.sonatype.com/artifact/io.github.aboutuip/xaiop) |
| Python | `pip install xaiop` | [PyPI](https://pypi.org/project/xaiop/0.19.0/) |
| Go | `go get github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.19.0` | [pkg.go.dev](https://pkg.go.dev/github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.19.0) |

第一次调用（Node.js）：

```js
import { parseSync, encodeSync, XaiopStream } from "@xuan0104/xaiop";

parseSync(">\na:1\n");        // 线格式 → { a: 1 }
encodeSync({ a: 1, b: 2 });   // JSON → 线格式，每个顶层键一个 `.` 相位

const stream = new XaiopStream(url, { cover: false });
stream.onChunk((diff) => { /* 该相位的 JSON */ });
await stream.send({ transport: "http" });
```

其他语言的第一步：Java `Xaiop.parse(...)` / `Xaiop.encode(...)` · Python `parse_sync(...)` / `encode_sync(...)` · Go `xaiop.Parse(...)` / `xaiop.Encode(...)`。

能力面：parse（含字节扫描）· encode · merge · engine 存储 · 带相位 Diff 的流式消费 · WebSocket 会话 · 控制根（`#!` session / resume / ack / snapshot）· typeCheck · 行拦截 · Annotation Span · 可选 seats · 兼容模式。

| 入口 | 运行环境 |
| --- | --- |
| `@xuan0104/xaiop` | Node.js —— 完整能力，含 `XaiopWs` listen 与 connect |
| `@xuan0104/xaiop/browser` | 浏览器 —— 客户端子集，支持相位 Diff，只能 connect |
| `@xuan0104/xaiop/core` | 同构线核心，无网络 I/O |

Java、Python、Go 没有浏览器包。

| 技术栈 | 文档 | 代码 | 对等 |
| --- | --- | --- | --- |
| Node.js | [API](docs/sdk/nodejs/API.zh-CN.md) | [xaiop-sdk/nodejs](xaiop-sdk/nodejs/) | 主实现 |
| Java | [指南](docs/sdk/java/README.zh-CN.md#安装) · [API](docs/sdk/java/API.zh-CN.md) | [xaiop-sdk/java](xaiop-sdk/java/) | [ALIGNMENT](docs/sdk/java/ALIGNMENT.zh-CN.md) |
| Python | [指南](docs/sdk/python/README.zh-CN.md) · [API](docs/sdk/python/API.zh-CN.md) | [xaiop-sdk/python](xaiop-sdk/python/) | [ALIGNMENT](docs/sdk/python/ALIGNMENT.zh-CN.md) |
| Go | [指南](docs/sdk/go/README.zh-CN.md#安装) · [API](docs/sdk/go/API.zh-CN.md) | [xaiop-sdk/go](xaiop-sdk/go/) | [ALIGNMENT](docs/sdk/go/ALIGNMENT.zh-CN.md) |

跨栈：[行为契约](docs/sdk/behavioral-contract.zh-CN.md) · [一致性测试台](xaiop-sdk/conformance/) · [阶段计时](docs/performance.zh-CN.md)

<a id="scenarios"></a>

## 3. 今天就能用的场景

| 场景 | 什么时候用 | 指南 |
| --- | --- | --- |
| 流式传输 | 要把线格式搬上 HTTP / SSE / WebSocket，需要分帧规则，以及相位 Diff / 已提交快照 / 最终快照的区分 | [streaming-transport](docs/practice/streaming-transport.zh-CN.md) |
| WebSocket 骨架流 | 长连接会话里，约定好的顶层键谁先就绪谁先推 —— Node 生产、浏览器消费 | [skeleton-stream](docs/practice/skeleton-stream.zh-CN.md) |
| 键控状态建模 | 要对「行」做定位 / 广播 / 删除 —— 优先用键控 map；必须保持 JSON 数组时用 `?` | [keyed-state-modeling](docs/practice/keyed-state-modeling.zh-CN.md) |

跑起来看看：

```bash
# Node 演示每个 clone 需先构建一次 SDK：cd xaiop-sdk/nodejs && npm install && npm run build:ts
node demos/nodejs/demo.js docs/examples/complex.xaiop
python demos/python/demo.py docs/examples/complex.xaiop
cd demos/go && go run .
```

官方落地页（React + Vite，仅深色）：

```bash
cd views && npm install && npm run dev
# → http://127.0.0.1:5173/
```

编辑器工具：[plugins/](plugins/) 是可选宿主（首个：[VS Code / Cursor](plugins/vscode-xaiop/)），只做呈现、lint UI、实时查阅与 encode 交互。它们不具权威性 —— 插件永远不定义线格式。

<a id="research"></a>

## 4. 研究与历史

- [论文](docs/papers/xaiop-cursor-construction-wire.zh-CN.md) ——《XAIOP：面向双向真流式结构化数据传输的游标构造线协议》。参考性研究，不是线定义；其研究对象是协议 0.6.0 Frozen，[简体中文全文](docs/papers/xaiop-cursor-construction-wire.zh-CN.md)为文稿原文，另有 [English summary](docs/papers/xaiop-cursor-construction-wire.md)。
- [封存归档](docs/archive/) —— 刻意不放进现行路径的快照，含 LLM 发射实践包。
- [发布索引](docs/meta/releases.zh-CN.md) · [修订史](docs/meta/revisions.zh-CN.md) · [发布说明](docs/meta/release-notes-2026-12-06-sdk-0.19.0.zh-CN.md)
- [skills/](skills/) —— 2026-08-04 起不再作为官方产品提供；源码作为保留的协议摘要留在仓库里，对齐 0.6.0。

## XAIOP 不是什么

- 不是确定性程序之间数据交换格式的 JSON 替代品。
- 不是面向任意 JSON 文档的通用补丁 / 演化语言。
- 「eXtensible AI Output Protocol」是遗留命名 —— 它不定义范围，也不定义主要用例。
- 演示、本落地页与编辑器插件都是工具，永远不构成线格式含义的证据。

## 版本与封存

| | 版本 | 位置 |
| --- | --- | --- |
| 协议（当前） | **0.8.0 Frozen**，封存于 2026-12-06 | [docs/protocol-0.8/](docs/protocol-0.8/) |
| 协议（上一个） | 0.7.0 Frozen | [docs/protocol/](docs/protocol/) |
| SDK | **0.19.0** —— Node.js · Java · Python · Go | [xaiop-sdk/](xaiop-sdk/) |

封存即不可变：已封存的包版本永不改变含义，后续任何线格式变更都必须换新版本号。规则见 [状态与版本](docs/meta/status-and-versioning.zh-CN.md)。

## 仓库地图

| 路径 | 内容 |
| --- | --- |
| [docs/](docs/) | protocol（0.7.0 封存）· protocol-0.8（当前）· practice · sdk · meta · papers · archive · examples |
| [xaiop-sdk/](xaiop-sdk/) | nodejs · java · python · go · conformance · timing |
| [demos/](demos/) | nodejs · python · go |
| [views/](views/) | 官方落地页（React + Vite，仅深色） |
| [plugins/](plugins/) | 可选、非权威的编辑器宿主 |
| [skills/](skills/) | 保留的协议摘要（非产品） |
| [resources/](resources/) | 标识与测试截图 |

## 许可

[MIT](LICENSE) © 2026 小萱baibai
