import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { XaiopSession as NodeSession } from "../dist/index.js";
import { XaiopSession as BrowserSession } from "../dist/browser/index.js";

function crossOrder(Session) {
  const session = new Session({
    seats: true,
    sessionId: "sess",
    mode: "cross",
    quantumLines: 1,
  });
  session.ingest(session.helloFrame());
  const a = session.openSlice({ path: ["a"], id: "a", role: "producer", quantumLines: 1 });
  const b = session.openSlice({ path: ["b"], id: "b", role: "producer", quantumLines: 1 });
  a.write("k:1\n.\n");
  b.write("m:1\n.\n");
  return {
    wire: session.takeOutbound().replace(/: /g, ":"),
    a: a.logSeq,
    b: b.logSeq,
  };
}

describe("seat browser parity", () => {
  test("parity.browser-cross", () => {
    const node = crossOrder(NodeSession);
    const browser = crossOrder(BrowserSession);
    assert.equal(browser.wire, node.wire);
    assert.equal(browser.a, node.a);
    assert.equal(browser.b, node.b);
    assert.match(node.wire, /k:1/);
    assert.match(node.wire, /m:1/);
  });
});
