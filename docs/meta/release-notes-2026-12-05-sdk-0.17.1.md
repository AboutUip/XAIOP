# Release notes — SDK 0.17.1 (2026-12-05)

[English](release-notes-2026-12-05-sdk-0.17.1.md) · [简体中文](release-notes-2026-12-05-sdk-0.17.1.zh-CN.md)

| Field | Value |
| --- | --- |
| SDK | **0.17.1** (Node · Java · Python · Go) |
| Protocol | **0.7.0** Frozen |
| Kind | Patch — decide hook, memory switches, buffer watermark; wire unchanged |
| Registries | Not published. Published **0.17.0** stays as it is |

## Summary

Byte scan no longer rewalks a long Content line on every escape. The consumer can decide at three moments: after a text fragment is unescaped, before a finished line is written into the tree, and when that line is about to fail. The event log is no longer kept after each call, and a path subscription can skip sibling subtrees. A receive-buffer watermark notifies the caller once per crossing.

## Decide hook

With no hook registered, event sequences match **0.17.0**. `structure` and `guess` stay the built-in recover policies, and a hook can ask for them by name.

| Language | Register | Drop | Keep | Rewrite |
| --- | --- | --- | --- | --- |
| Node | `onDecide(fn)` | `null` | `undefined` | `string` |
| Java | `onDecide(fn)` | `Decide.DROP` | `null` | `String` |
| Python | `on_decide(fn)` | `DROP` | `None` | `str` |
| Go | `OnDecide(fn)` | `DecideDrop` | `nil` | `string` |

`when` is `"text"`, `"line"`, or `"error"`. On an error the hook may also return `decideStructure` / `decideGuess` (Java `Decide.structure` / `Decide.guess`, Go `DecideStructure` / `DecideGuess`).

Node, Java, Python, and Go `XaiopStream` and WebSocket connections take the same hook. Register it before the first byte, or pass `decide` to the constructor / `connect` options. The hook sees the original chunks; decided lines then enter the control demux.

## Memory

`push` and `finish` still return that call's events. The parser then drops them from `events`, unless retention is on.

| Language | Keep the log | Subscribe a path | Keep every subtree |
| --- | --- | --- | --- |
| Node | `retainEvents: true` or `retainEventsLog()` | `watch(path)` | `watchAll()` |
| Java | `retainEvents()` | `watch(path)` | `watchAll()` |
| Python | `retain_events=True` or `retain_events_log()` | `watch(path)` | `watch_all()` |
| Go | `RetainEvents()` | `Watch(path)` | `WatchAll()` |

`XaiopSink.on` watches that path. `onEvent` keeps the whole document. A subscription covers its ancestors and its descendants. An unsubscribed sibling subtree is not written into the tree and does not emit content events. Callbacks stay exact-match. With no watch, the returned batch and the final tree match a parser that keeps everything.

## Buffer watermark

`budget(n)` on the checkpoint engine, stream, or WebSocket session sets a receive-buffer length. `onBudget` runs once when `bufferStats().length` goes from below `n` to `n` or above, and again only after the length drops below `n` and crosses it later. The argument is that `bufferStats()` object. The return value is ignored. Call `compactCommitted()` inside the hook to drop the committed prefix. The engine does not compact on its own.

## Line and tree ceilings

`lineLimit` is the decoded length of the open content value. `treeLimit` is the characters fed into the addressable tree: structure lines by their length, content by key length plus value length, and a later write of the same path replaces that path's content count. `.` is not counted. `onLimit` runs once when a ceiling is crossed, with `kind` (`"line"` or `"tree"`), `length`, `limit`, and `paths`. The return value is ignored. Walk mode has no tree, so `treeLimit` stays quiet there. An unsubscribed sibling is not added. Stream and WebSocket forward the same pair onto the checkpoint engine, where the open line is the raw value of the current physical line.

| Language | Limit | Notice |
| --- | --- | --- |
| Node | `budget(n)` or `budget` | `onBudget(fn)` |
| Java | `budget(n)` | `onBudget(fn)` |
| Python | `budget(n)` or `budget` | `on_budget(fn)` |
| Go | `Budget(n)` or `Budget` | `OnBudget(fn)` |

## Verify

```bash
cd xaiop-sdk/nodejs && npm test
cd ../python && python -m pytest
cd ../java && mvn -q test
cd ../go && go test ./...
```
