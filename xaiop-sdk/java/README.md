# XAIOP Java SDK

Maven project producing a publishable **JAR** (`io.github.aboutuip:xaiop` **0.17.0**, Java packages `io.xaiop.*`) for XAIOP protocol **v0.7.0 Frozen**, aligned with the Node.js reference ([`@xuan0104/xaiop`](https://www.npmjs.com/package/@xuan0104/xaiop) **0.17.0**).

Guide: [../../docs/sdk/java/README.md](../../docs/sdk/java/README.md) · 简体中文: [../../docs/sdk/java/README.zh-CN.md](../../docs/sdk/java/README.zh-CN.md)  
**Parity matrix:** [../../docs/sdk/java/ALIGNMENT.md](../../docs/sdk/java/ALIGNMENT.md) · [中文](../../docs/sdk/java/ALIGNMENT.zh-CN.md)  
Behavioral contract: [../../docs/sdk/behavioral-contract.md](../../docs/sdk/behavioral-contract.md)  
**Maven Central:** [MAVEN-CENTRAL.md](MAVEN-CENTRAL.md) · [中文](MAVEN-CENTRAL.zh-CN.md) — `io.github.aboutuip:xaiop:0.17.0`

```xml
<dependency>
  <groupId>io.github.aboutuip</groupId>
  <artifactId>xaiop</artifactId>
  <version>0.17.0</version>
</dependency>
```

```kotlin
implementation("io.github.aboutuip:xaiop:0.17.0")
```

Java packages remain `io.xaiop.*`. Guide: [../../docs/sdk/java/README.md](../../docs/sdk/java/README.md#install).

## Status

**Active** — full Node-aligned product surface (zero runtime dependencies, JDK 17+):

| Area | State |
| --- | --- |
| Parse / Encode / Merge / Engine / Compat×8 | Done |
| `XaiopSelector` phase subscriptions | [Strict document selection](../../docs/sdk/java/API.md#35-xaiopselector) |
| `&` delete · `#` annotation ignore (protocol **0.6.0**) | Done |
| `DotCheckpointEngine` (cover · history · Diff isolation · `@` Diff · buffer compact) | Done |
| `XaiopStream` (HTTP / SSE / RAW / WebSocket; cover · history · typeCheck · intercept · Annotation Span · control · `chunks()`) | Done |
| typeCheck / TypeRegistry / freeze | Done |
| Line intercept · Annotation Span | Done |
| Control Root (`#!` session / ack / resume / snapshot / seq) | Done |
| `XaiopWs` listen + connect (RFC6455 server + JDK HttpClient client) | Done |
| Phase encode · `symbolKeys` | Done |

Parity is asserted by a JUnit suite that ports Node reference scenarios. Encode output is
byte-identical to Node's for shared fixtures (ECMAScript `Number::toString` float surface).
There is no automated Node↔Java golden comparison in CI. See
[ALIGNMENT.md](../../docs/sdk/java/ALIGNMENT.md) and
[How parity is verified](../../docs/sdk/java/README.md#how-parity-is-verified).

**Note:** Java has no browser subpath (unlike `xaiop/browser`); listen and connect share one JDK package.

### Test inventory (ported suite)

| Area | Classes |
| --- | --- |
| Core | `ParseTest` · `LiveParseTest` · `XaiopTest` · `CompatTest` · `EncodeTest` · `EncodeRobustTest` · `MergeTest` · `MergeRobustTest` · `EngineTest` · `SymbolKeysTest` |
| Phase selection | `XaiopSelectorTest` (shared corpus, fragmented input, scarce heap and sparse allocation) |
| Protocol ops | `BangAtTest` · `AmpDeleteTest` · `HashAnnotationTest` |
| Checkpoint | `CheckpointTest` · `CheckpointRobustTest` · `HistoryTest` · `CheckpointDiffIsolationTest` · `CheckpointBufferCompactTest` |
| Stream | `StreamTest` · `StreamHttpTest` · `StreamConsistencyTest` · `StreamAdvancedTest` · `StreamControlTest` |
| Advanced | `TypeCheckTest` · `WsTypeCheckTest` · `LineInterceptTest` · `AnnotationSpanTest` · `ControlPlaneTest` · `ControlCoverageTest` · `ControlResumeTest` · `WsSessionTest` · `WsDeepTest` · `PhaseEncodeTest` · `SdkSurfaceTest` |

## Build

```bash
mvn test                  # full suite
mvn -DskipTests package
```

Artifact: `target/xaiop-0.17.0.jar` · Requires JDK 17+.

Stage timing (same stage names as Node/Python/Go): from [`../timing/`](../timing/) run `npm run bench:java` (writes `java/last-bench.json`). Parse↔JSON: `npm run bench:java:json-gate`. Extreme-perf tip (**2026-08-09**): [../../docs/meta/release-notes-2026-08-09-sdk-extreme-perf-internal.md](../../docs/meta/release-notes-2026-08-09-sdk-extreme-perf-internal.md). Prior internal notes: [../../docs/meta/release-notes-2026-08-08-java-0.15.1-internal.md](../../docs/meta/release-notes-2026-08-08-java-0.15.1-internal.md).

## Layout

```text
src/main/java/io/xaiop/
  Xaiop.java             facade: parse · encode · merge · checkpoint · stream · ws
  Parse.java             parse / LiveXaiopParser (+ cursorRestoreLines)
  XaiopSelector.java     phase subscriptions (ALL / DATA)
  Encode.java / Merge.java / XaiopEngine.java / …
  types/                 TYPE · TypeRegistry · TypeFreezeSession · XaiopTypeError
  control/               ControlDemux · ControlPlaneHost · ResumeWireLog · …
  stream/                 DotCheckpointEngine · ParseHistory · XaiopStream · LineIntercept
                          AnnotationSpan · PhaseEncode · Materialize · Transport · …
                          (+ package-private CheckpointDiffBuild / Cover / Scan / Async)
  ws/                    XaiopWs · XaiopWsConnection · XaiopWsHub · Rfc6455*
  compat/ · internal/
```

## Minimal examples

```java
import io.xaiop.Xaiop;
import io.xaiop.stream.*;

// Stream consumer (RAW)
XaiopStream s = Xaiop.stream("raw://demo");
s.onChunk(diff -> System.out.println("diff=" + diff));
s.onDone(snap -> System.out.println("done=" + snap));
s.sendRaw(java.util.List.of(">\na:1\n.\n", ">b\nc:2\n.\n"));
```

```java
import io.xaiop.ws.*;

// WebSocket listen + connect
XaiopWsHub hub = XaiopWs.listen(new XaiopWsHub.ListenOptions().port(0).host("127.0.0.1")).join();
hub.onConnection(conn -> {
  conn.pushJson("title", "hello", false);
  conn.end();
});
XaiopWs.ConnectOptions opts = new XaiopWs.ConnectOptions();
opts.onPhase(diff -> System.out.println(diff));
XaiopWsConnection client = XaiopWs.connect(hub.url(), opts).join();
hub.close().join();
```

Advanced WS options: `ListenOptions.protocols` / `maxPayload` / `serverSocket` / `path` (same-port
`GET /health` multiplex); `ConnectOptions.protocols`. JDK `HttpServer` attach is not supported —
use `serverSocket` instead of Node `listen({ server })`. See
[ALIGNMENT.md](../../docs/sdk/java/ALIGNMENT.md) §6.
