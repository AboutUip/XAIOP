# Release notes — SDK 0.18.0 (2026-12-06)

[English](release-notes-2026-12-06-sdk-0.18.0.md) · [简体中文](release-notes-2026-12-06-sdk-0.18.0.zh-CN.md)

| | |
| --- | --- |
| SDK | **0.18.0** (Node · Java · Python · Go) |
| Protocol | **0.7.0** Frozen |
| Registries | npm `@xuan0104/xaiop@0.18.0` · Maven Central `io.github.aboutuip:xaiop:0.18.0` · PyPI `xaiop` 0.18.0 · Go tag `xaiop-sdk/go/v0.18.0` |

Opt-in seats. `XaiopSession` defaults to `seats: false` and does not advertise `xaiop/slice/v1`. With seats on, a session can bind lane slices, stamp each phase with `#!xaiop/slice/v1`, join named seats on `logSeq`, and keep a `#` projection out of the JSON tree. Cross mode yields between ready slices. One ready slice does not yield. Budget and limit hooks stay per engine, and their return values are still ignored.

Go exposes this as `seat.NewSession`. The earlier 0.17.1 decide hook, retain-events default, path watch, buffer budget, and line/tree limits stay as they were.

Fixture: `xaiop-sdk/conformance/seat/cases.json`. Note: [../sdk/nodejs/notes/seats.md](../sdk/nodejs/notes/seats.md).
