# XAIOP

<p align="center">
  <img src="resources/xaiop-mark.svg" width="96" height="96" alt="XAIOP mark" />
</p>

<p align="center">
  <strong>A streaming, line-oriented wire for building structured data one cursor step at a time.</strong><br/>
  <sub>The writer walks a cursor; the program holds the tree and materializes JSON — including mid-stream phases.</sub>
</p>

<p align="center">
  <a href="docs/protocol-0.8/"><img alt="Protocol 0.8.0 Frozen" src="https://img.shields.io/badge/protocol-0.8.0_Frozen-14b8a6?style=flat-square&labelColor=0b1220" /></a>
  <a href="docs/meta/releases.md"><img alt="SDK 0.19.0" src="https://img.shields.io/badge/SDK-0.19.0-22c55e?style=flat-square&labelColor=0b1220" /></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-38bdf8?style=flat-square&labelColor=0b1220" /></a>
  <a href="docs/"><img alt="Documentation index" src="https://img.shields.io/badge/docs-index-64748b?style=flat-square&labelColor=0b1220" /></a>
</p>

<p align="center">English · <a href="README.zh-CN.md">简体中文</a></p>

---

## XAIOP in 30 seconds

A generator does not have to emit a finished, globally correct JSON tree. It emits **cursor construction steps**, one per line, and the SDK materializes the JSON.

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

materializes as:

```json
{
  "meta": { "name": "demo", "version": 1 },
  "tags": ["alpha", "beta"],
  "users": [{ "id": 1, "name": "alice" }]
}
```

| Line | Meaning |
| --- | --- |
| `>` / `>name` / `>name-` | enter an object / a named child / a named array |
| `<` | pop one level |
| `key:value` / `:value` | a property / an array item |
| `.` | reset the cursor to the root — this closes a stream phase |

Full fixture: [complex.xaiop](docs/examples/complex.xaiop) → [complex.expected.json](docs/examples/complex.expected.json)

## Why not just write JSON

| One-shot finished structure | Cursor construction |
| --- | --- |
| The writer must pair braces and track depth across the whole document | Each line is a local next step; nothing to pair |
| A long output becomes a memory test | A long output is a sequence of small steps |
| Partial output is usually not consumable | `.` phases are consumable mid-stream |
| A malformed tail can invalidate the whole document | Parse is deterministic — no silent repair by default |

The generator can be anything: a program, an `encode` pipeline, a WebSocket push — or a model.

## Four doors

| If you are… | Go to |
| --- | --- |
| implementing or auditing the wire | [1. Protocol](#protocol) |
| shipping an application on an SDK | [2. SDK](#sdk) |
| looking for a scenario you can use today | [3. Scenarios](#scenarios) |
| evaluating the design or the history | [4. Research and history](#research) |

---

<a id="protocol"></a>

## 1. Protocol (for implementers)

**Current package: 0.8.0 Frozen**, sealed 2026-12-06.

| Document | Decides |
| --- | --- |
| [protocol-0.8/syntax.md](docs/protocol-0.8/syntax.md) | what one line is |
| [protocol-0.8/hierarchy.md](docs/protocol-0.8/hierarchy.md) | the tree, the cursor, path segments, element addresses |

0.8.0 does not rewrite 0.7.0. The sealed 0.7.0 text stays in [docs/protocol/](docs/protocol/), and Content typing, line endings and streaming keep their sealed 0.7.0 meaning. What 0.8.0 adds is a **closed** set of cursor operators — sealing adds no further operator:

| Line | Effect |
| --- | --- |
| `+n`, `+n'addr` | insert an empty object at index `n` |
| `>'addr` | append an empty object to the array and bind an element address |
| `'addr value` | append a scalar to the array and bind an element address |
| `~src>>dst` | move a value along absolute paths |
| `^src>>dst` | deep-copy a value along absolute paths |
| `%old>new` | rename a key on the current object |
| `?-1` | enter the last element (the only negative index) |
| `?a..b` | closed index range, broadcast |
| `?'addr` | enter the element bound to that address |

Element addresses live in parser memory only — they never appear in materialized JSON.

Rules worth knowing before you implement:

- Parsers are **not** required to repair or guess malformed input; there is no silent repair by default.
- Once an operator's checks pass, a later failure does not roll back what that line already wrote.
- A conformance claim must cite a package version — "Conforms to XAIOP protocol package 0.8.0 (Frozen)", never "the latest Frozen".

Also: [what XAIOP is](docs/overview/introduction.md) · [design principles](docs/overview/design-principles.md) · [terminology](docs/terminology/glossary.md) · [requirements](docs/requirements/functional-requirements.md) · [conformance](docs/conformance/conformance.md) · [authority chain](docs/SEPARATION.md)

<a id="sdk"></a>

## 2. SDK (for application developers)

This tree ships **0.19.0** for four runtimes, all implementing protocol **0.8.0 Frozen**. Node.js is the primary reference; Java, Python and Go are aligned at observable-semantics level. Registry status: [docs/meta/releases.md](docs/meta/releases.md).

| Runtime | Install | Package |
| --- | --- | --- |
| Node.js ≥ 18 | `npm install @xuan0104/xaiop` | [npm](https://www.npmjs.com/package/@xuan0104/xaiop) |
| Java | `io.github.aboutuip:xaiop:0.19.0` | [Maven Central](https://central.sonatype.com/artifact/io.github.aboutuip/xaiop) |
| Python | `pip install xaiop` | [PyPI](https://pypi.org/project/xaiop/0.19.0/) |
| Go | `go get github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.19.0` | [pkg.go.dev](https://pkg.go.dev/github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.19.0) |

First call, Node.js:

```js
import { parseSync, encodeSync, XaiopStream } from "@xuan0104/xaiop";

parseSync(">\na:1\n");        // wire → { a: 1 }
encodeSync({ a: 1, b: 2 });   // JSON → wire, one `.` phase per top-level key

const stream = new XaiopStream(url, { cover: false });
stream.onChunk((diff) => { /* that phase's JSON */ });
await stream.send({ transport: "http" });
```

The same first step elsewhere: Java `Xaiop.parse(...)` / `Xaiop.encode(...)` · Python `parse_sync(...)` / `encode_sync(...)` · Go `xaiop.Parse(...)` / `xaiop.Encode(...)`.

Surface: parse (including byte scan) · encode · merge · engine store · streaming with phase Diff · WebSocket sessions · Control Root (`#!` session / resume / ack / snapshot) · typeCheck · line intercept · Annotation Span · opt-in seats · compatibility mode.

| Entry | Environment |
| --- | --- |
| `@xuan0104/xaiop` | Node.js — full surface, including `XaiopWs` listen and connect |
| `@xuan0104/xaiop/browser` | browsers — client subset, phase Diff supported, connect only |
| `@xuan0104/xaiop/core` | isomorphic wire core, no network I/O |

Java, Python and Go have no browser package.

| Stack | Docs | Code | Parity |
| --- | --- | --- | --- |
| Node.js | [API](docs/sdk/nodejs/API.md) | [xaiop-sdk/nodejs](xaiop-sdk/nodejs/) | primary |
| Java | [guide](docs/sdk/java/README.md#install) · [API](docs/sdk/java/API.md) | [xaiop-sdk/java](xaiop-sdk/java/) | [ALIGNMENT](docs/sdk/java/ALIGNMENT.md) |
| Python | [guide](docs/sdk/python/README.md) · [API](docs/sdk/python/API.md) | [xaiop-sdk/python](xaiop-sdk/python/) | [ALIGNMENT](docs/sdk/python/ALIGNMENT.md) |
| Go | [guide](docs/sdk/go/README.md#install) · [API](docs/sdk/go/API.md) | [xaiop-sdk/go](xaiop-sdk/go/) | [ALIGNMENT](docs/sdk/go/ALIGNMENT.md) |

Cross-stack: [behavioral contract](docs/sdk/behavioral-contract.md) · [conformance harness](xaiop-sdk/conformance/) · [stage timing](docs/performance.md)

<a id="scenarios"></a>

## 3. Scenarios you can build today

| Scenario | Use it when | Guide |
| --- | --- | --- |
| Streaming transport | you carry wire over HTTP / SSE / WebSocket and need framing rules, and phase Diff vs committed Snapshot vs final Snapshot | [streaming-transport](docs/practice/streaming-transport.md) |
| Skeleton stream over WebSocket | a long-lived session pushes agreed top-level keys as each one becomes ready — Node produces, browsers consume | [skeleton-stream](docs/practice/skeleton-stream.md) |
| Keyed state modeling | you need locate / broadcast / delete on rows — prefer keyed maps, or `?` when the snapshot must stay a JSON array | [keyed-state-modeling](docs/practice/keyed-state-modeling.md) |

Run something:

```bash
# Node demo needs a built SDK once per clone: cd xaiop-sdk/nodejs && npm install && npm run build:ts
node demos/nodejs/demo.js docs/examples/complex.xaiop
python demos/python/demo.py docs/examples/complex.xaiop
cd demos/go && go run .
```

Official landing page (React + Vite, dark only):

```bash
cd views && npm install && npm run dev
# → http://127.0.0.1:5173/
```

Editor tooling: [plugins/](plugins/) holds optional hosts (first: [VS Code / Cursor](plugins/vscode-xaiop/)) for presentation, lint UI, live inspect and encode UX. They are non-authoritative — a plugin never defines the wire.

<a id="research"></a>

## 4. Research and history

- [Paper](docs/papers/xaiop-cursor-construction-wire.md) — *XAIOP: A Cursor-Construction Wire Protocol for Bidirectional True-Streaming Structured Data*. Informative research, not the wire; it studies protocol 0.6.0 Frozen, and the [Chinese full text](docs/papers/xaiop-cursor-construction-wire.zh-CN.md) is the manuscript of record.
- [Sealed archives](docs/archive/) — snapshots kept out of the live path, including the LLM emit practice pack.
- [Releases](docs/meta/releases.md) · [revisions](docs/meta/revisions.md) · [release notes](docs/meta/release-notes-2026-12-06-sdk-0.19.0.md)
- [skills/](skills/) — discontinued as a product on 2026-08-04; the source stays as a retained protocol digest aligned to 0.6.0.

## What XAIOP is not

- Not a replacement for JSON as the data format between deterministic programs.
- Not a universal patch or evolution language for arbitrary JSON documents.
- "eXtensible AI Output Protocol" is legacy naming — it does not define the scope or the primary use case.
- Demos, this landing page and editor plugins are tooling; they are never evidence of wire meaning.

## Versions and sealing

| | Version | Where |
| --- | --- | --- |
| Protocol (current) | **0.8.0 Frozen**, sealed 2026-12-06 | [docs/protocol-0.8/](docs/protocol-0.8/) |
| Protocol (previous) | 0.7.0 Frozen | [docs/protocol/](docs/protocol/) |
| SDK | **0.19.0** — Node.js · Java · Python · Go | [xaiop-sdk/](xaiop-sdk/) |

Sealed means immutable: a sealed package version never changes meaning, and any later wire change needs a new version number. Rules: [status and versioning](docs/meta/status-and-versioning.md).

## Repository map

| Path | Contents |
| --- | --- |
| [docs/](docs/) | protocol (0.7.0 sealed) · protocol-0.8 (current) · practice · sdk · meta · papers · archive · examples |
| [xaiop-sdk/](xaiop-sdk/) | nodejs · java · python · go · conformance · timing |
| [demos/](demos/) | nodejs · python · go |
| [views/](views/) | Official landing page (React + Vite, dark only) |
| [plugins/](plugins/) | optional, non-authoritative editor hosts |
| [skills/](skills/) | retained protocol digest (not a product) |
| [resources/](resources/) | logo and test screenshots |

## License

[MIT](LICENSE) © 2026 小萱baibai
