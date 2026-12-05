package io.xaiop;

import java.util.List;
import java.util.Map;
import java.util.function.Function;

/**
 * Forwards only lines a decide hook kept. A stream runs this before control demux so a split
 * content chunk is visible to the hook before the line is reassembled.
 */
public final class DecideGate {
  private final XaiopByteParser parser;
  private boolean finished;

  public DecideGate(boolean symbolKeys, List<Function<Map<String, Object>, Object>> deciders) {
    parser = new XaiopByteParser(XaiopByteParser.WALK, symbolKeys, true);
    parser.retainWire();
    if (deciders != null) {
      for (Function<Map<String, Object>, Object> fn : deciders) {
        if (fn != null) parser.onDecide(fn);
      }
    }
  }

  public DecideGate onDecide(Function<Map<String, Object>, Object> fn) {
    parser.onDecide(fn);
    return this;
  }

  public String push(String chunk) {
    if (chunk == null || chunk.isEmpty()) return "";
    parser.push(chunk);
    return parser.takeWire();
  }

  public String finish() {
    if (!finished) {
      parser.finish();
      finished = true;
    }
    return parser.takeWire();
  }
}
