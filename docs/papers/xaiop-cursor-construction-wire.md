# XAIOP: A Cursor-Construction Wire Protocol for Bidirectional True-Streaming Structured Data — Design, Implementation and Evaluation

[English summary](xaiop-cursor-construction-wire.md) · [简体中文全文](xaiop-cursor-construction-wire.zh-CN.md) · [Papers index](README.md)

| Field | Value |
| --- | --- |
| Document ID | `PAPER-XAIOP-2026` |
| Type | Research manuscript (**informative**, not a specification) |
| Manuscript of record | [Simplified Chinese full text](xaiop-cursor-construction-wire.zh-CN.md) |
| Version baseline | Protocol 0.6.0 Frozen (syntax workline 0.7.0 Draft) · PROT-STREAM 0.4.0 Frozen · SDKs 0.16.0 |
| Manuscript date | 2026-08-31 |
| Normative | **No** — normative sources are [protocol/](../protocol/README.md) and [meta/releases.md](../meta/releases.md) |

> **Note.** This page is an English summary and navigation entry. The full manuscript — including all six chapters, figures, references and appendices — is the [Simplified Chinese full text](xaiop-cursor-construction-wire.zh-CN.md). The paper is **informative** research: it does not redefine the wire, and the sealed protocol packages remain authoritative.

---

## Abstract

Text-based structured data formats, exemplified by JSON, have become the de facto standard for inter-application data exchange, while real-time UIs, streaming APIs and long-lived sessions are shifting consumption from “wait for completeness” to “progressive usability”. However, that bytes can arrive in chunks does not imply that structure can be consumed in chunks: the bracket pairing, depth bookkeeping and long-range syntactic dependencies of JSON grammar lock the safe materialization of any substructure to the end of the stream, a limitation further amplified in LLM structured output by unclosed deep nesting and truncation of long outputs. The research problem of this thesis is that existing wire formats cannot safely materialize intermediate states of a single logical tree without waiting for the stream tail, offloading the structural state machine onto consumers, or silently repairing malformed input.

To address this problem, this thesis designs, implements and evaluates XAIOP, a streaming, line-oriented cursor-construction wire protocol (protocol 0.6.0 Frozen; reference implementation Node.js SDK 0.16.0). Each line is a cursor instruction rather than a record boundary: the writer drives construction with local instructions such as enter, ascend, locate and delete, while the parser deterministically materializes the instruction stream into a structured tree — “the writer walks the cursor; the program holds the tree”. Explicit phase (`.`) markers delimit safely consumable block boundaries, and Snapshot/Diff dual views give a fourth deterministic answer to when to materialize. The design follows seven principles including generator-first, zero-computation and deterministic parsing, and delimits its boundaries with explicit non-goals: it is not a replacement for the inter-service JSON bus, and it never silently repairs malformed input. At the session layer, XAIOP supports a bidirectional session of “data downlink + control uplink”: consumers send handshake, acknowledgement and resume requests upstream via control-root frames, with dual sequence spaces enabling session-level recovery. The implementation comprises a three-layer architecture, a phase-Diff materialization engine and four-language SDKs with aligned observable semantics and conformance-test facilities.

On a 2-core shared Xeon VM with 4 GiB RAM (harness 0.2.1), our first-hand measurements show that streaming consumption reaches its first usable result at only 4% of its completion time, whereas one-shot schemes materialize nothing before completion; for identical revision sequences, cursor-instruction bytes amount to only 21%–66% of JSON Patch absolute-path bytes (20/20 points); an end-to-end WebSocket session transfers 16,592 B downlink, 1/6.48 of the per-phase full-resend baseline, with resume saving a further 49.4% when local state is retained; when truncated at 25%/50%/75%, the materialized prefixes remain 24.6%/49.7%/74.9% value-correct, versus 0% for the Full JSON and Protobuf references. The costs are equally quantified: a parsing gate of 2.187× over native JSON parsing, and a wire size 1.61× that of Protobuf. An in-house archived experiment (single-day snapshot of 2026-08-02, two closed-source models, four runs) indicates that replacing bracket-balanced output with cursor instructions raises the structural success rates of the two tested models (GPT-5.6 Terra, Gemini 3.6 Flash) from 86.1% and 91.7% to 94.4% and 97.2% respectively, and from 0% to 100% on the deeply nested DEEPWIDE task.

To the best of our knowledge, a literature search has found no precedent for organizing such a protocol around writer-side cursor instructions that drive materialization. XAIOP is positioned as an enabler rather than a rival: instead of replacing JSON, Protobuf and other established schemes, it serves as a low-overhead carrier layer that supplies the previously missing progressive materialization capability for bidirectional, truly streaming structured data transfer between generators and consumers.

**Keywords:** streaming transmission; structured data; cursor construction; progressive materialization; bidirectional session

---

## What the full paper covers

| Chapter | Content |
| --- | --- |
| **1. Introduction** | Background, research gap, four contributions (C1–C4), thesis outline |
| **2. Related work** | Streaming/incremental JSON parsing · line formats and patch standards · binary serialization and transport · LLM structured output · progressive delivery · CRDT/incremental construction; capability triangle and comparison table |
| **3. Protocol design** | Requirements G1–G6 / NG1–NG6, principles P1–P7, line grammar and cursor operators, cursor state machine and boundary semantics, phases and materialization propositions, control-root bidirectional session |
| **4. System implementation** | Three-layer separation, `DotCheckpointEngine` phase-Diff materialization, four-language SDK alignment, WebSocket case study, encoder toolchain, conformance facilities |
| **5. Evaluation** | Five-scheme comparison, addressing/revision cost (20 points), end-to-end WS session and resume, chunking/rate/truncation sensitivity, archived LLM structure experiment |
| **6. Conclusion** | Contribution-by-contribution verification, limitations, future work |
| **Appendices** | A: EBNF and operator tables · B: conformance and version sealing · C: benchmark environment, commands and raw-data index |

All figures are embedded in the [Chinese full text](xaiop-cursor-construction-wire.zh-CN.md); the original assets live under [`media/`](media/).

---

## Key measurements at a glance

| Claim | Measured result |
| --- | --- |
| First usable time (streaming) | 4% of XAIOP's own completion time; one-shot schemes = 100% |
| Addressing / revision cost | 21%–66% of JSON Patch bytes across 20/20 points |
| Bidirectional WS session | 16,592 B downlink = 1/6.48 of per-phase full resend |
| Resume with local state | 49.4% saved vs. full replay |
| Truncation at 25% / 50% / 75% | 24.6% / 49.7% / 74.9% value-correct prefix (Full JSON and Protobuf: 0%) |
| Parsing cost | 2.187× native JSON parse |
| Wire size | 1.61× Protobuf |
| Archived LLM experiment | Structural success 86.1%→94.4% and 91.7%→97.2%; DEEPWIDE 0%→100% |

---

## Citation

XAIOP Project. *XAIOP: A Cursor-Construction Wire Protocol for Bidirectional True-Streaming Structured Data — Design, Implementation and Evaluation* [Manuscript]. 2026. <https://github.com/AboutUip/XAIOP/blob/main/docs/papers/xaiop-cursor-construction-wire.zh-CN.md>.

Related normative material: [protocol/syntax.md](../protocol/syntax.md) · [protocol/streaming.md](../protocol/streaming.md) · [meta/releases.md](../meta/releases.md) · [performance.md](../performance.md).
