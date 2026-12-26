package io.xaiop;

import static io.xaiop.XaiopSelector.MISSING;
import static io.xaiop.XaiopSelector.indexPart;

import io.xaiop.internal.LabelEscape;
import io.xaiop.internal.Parser;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Cursor and projection state for the selector's strict construction subset. */
final class SelectorData {
  static final class Plan {
    final Map<Object, Plan> children = new HashMap<>();
    int direct;
    int active;
    String singleKey;
  }

  private enum Kind { OBJECT, ARRAY }

  private abstract static class Node {
    final Plan plan;

    Node(Plan plan) {
      this.plan = plan;
    }

    abstract Kind kind();
    abstract Object get(Object part);

    Plan childPlan(Object part) {
      return plan == null ? null : plan.children.get(part);
    }
  }

  private static final class ObjectNode extends Node {
    // A named child records cursor shape even when none of its scalar fields are selected.
    LinkedHashMap<String, Object> fields;
    boolean otherContainers;

    ObjectNode(Plan plan) {
      super(plan);
    }

    @Override Kind kind() { return Kind.OBJECT; }

    @Override Object get(Object part) {
      return fields == null || !(part instanceof String) ? MISSING : fields.getOrDefault(part, MISSING);
    }

    void put(String key, Object value) {
      if (fields == null) fields = new LinkedHashMap<>();
      fields.put(key, value);
    }

    void remove(String key) {
      if (fields == null) return;
      fields.remove(key);
      if (fields.isEmpty()) fields = null;
    }
  }

  private static final class ArrayNode extends Node {
    long length;
    List<Object> dense;
    Map<Long, Object> sparse;

    ArrayNode(Plan plan, boolean covered) {
      super(plan);
      if (covered || direct(plan)) dense = new ArrayList<>();
    }

    @Override Kind kind() { return Kind.ARRAY; }

    @Override Object get(Object part) {
      if (!(part instanceof Number index)) return MISSING;
      if (dense != null) return index.longValue() < dense.size() ? dense.get(index.intValue()) : MISSING;
      return sparse == null ? MISSING : sparse.getOrDefault(index.longValue(), MISSING);
    }

    void put(long index, Object value) {
      if (dense != null) {
        // Covered arrays append every slot in wire order.
        dense.add(value);
      } else {
        if (sparse == null) sparse = new HashMap<>();
        sparse.put(index, value);
      }
    }
  }

  private static final class Frame {
    Kind kind;
    Node node;
    boolean covered;
  }

  private final Plan plan = new Plan();
  private final boolean symbolKeys;
  private final List<Frame> frames = new ArrayList<>();
  private int depth;
  private Node root;
  private boolean fragment;
  private Node target;
  private String targetKey;
  private long targetIndex;

  SelectorData(boolean symbolKeys) {
    this.symbolKeys = symbolKeys;
  }

  Plan[] subscribe(List<Object> path) {
    Plan[] steps = new Plan[path.size() + 1];
    Plan node = plan;
    steps[0] = node;
    for (int i = 0; i < path.size(); i++) {
      Object part = path.get(i);
      Plan child = node.children.get(part);
      if (child == null) {
        child = new Plan();
        node.children.put(part, child);
        node.singleKey = node.children.size() == 1 && part instanceof String key ? key : null;
      }
      node = child;
      steps[i + 1] = node;
    }
    node.direct++;
    for (Plan step : steps) step.active++;
    return steps;
  }

  Object read(List<Object> path) {
    if (root == null) return path.isEmpty() ? new LinkedHashMap<>() : MISSING;
    Object entry = root;
    for (Object part : path) {
      if (!(entry instanceof Node node)) return MISSING;
      entry = node.get(part);
    }
    return snapshot(entry);
  }

  private static Object snapshot(Object entry) {
    if (entry instanceof ObjectNode object) {
      Map<String, Object> copy = new LinkedHashMap<>();
      if (object.fields != null) object.fields.forEach((key, value) -> copy.put(key, snapshot(value)));
      return copy;
    }
    if (entry instanceof ArrayNode array) {
      // Only a covered array is ever delivered: a sparse array is traversed by index.
      List<Object> copy = new ArrayList<>(array.dense.size());
      for (Object value : array.dense) copy.add(snapshot(value));
      return copy;
    }
    return entry;
  }

  /** Drop payloads when a first-value subscription has retired. Preserve named shape and counts. */
  void release(List<Object> path) {
    Node node = root;
    if (node == null) return;
    for (Object part : path) {
      if (direct(node.plan)) return;
      if (node instanceof ArrayNode array && array.dense != null) {
        prune(array);
        return;
      }
      Object entry = node.get(part);
      if (entry == MISSING) return;
      Plan demand = node.childPlan(part);
      if (node instanceof ArrayNode array && !active(demand)) {
        array.sparse.remove(((Number) part).longValue());
        return;
      }
      if (!(entry instanceof Node child)) {
        if (!direct(demand) && node instanceof ObjectNode object) object.remove((String) part);
        return;
      }
      node = child;
    }
    prune(node);
  }

  private static void prune(Node node) {
    if (direct(node.plan)) return;
    if (node instanceof ArrayNode array) {
      Map<Long, Object> kept = null;
      if (active(array.plan)) {
        for (Map.Entry<Object, Plan> binding : array.plan.children.entrySet()) {
          if (!(binding.getKey() instanceof Number index) || !active(binding.getValue())) continue;
          Object entry = array.get(index);
          if (entry instanceof Node child) prune(child);
          else if (entry == MISSING || !direct(binding.getValue())) continue;
          if (kept == null) kept = new HashMap<>();
          kept.put(index.longValue(), entry);
        }
      }
      array.dense = null;
      array.sparse = kept;
      return;
    }
    ObjectNode object = (ObjectNode) node;
    if (object.fields == null) return;
    int before = object.fields.size();
    object.fields.entrySet().removeIf(binding -> {
      if (binding.getValue() instanceof Node child) {
        prune(child);
        return false;
      }
      return !direct(object.childPlan(binding.getKey()));
    });
    if (object.fields.isEmpty()) object.fields = null;
    else if (object.fields.size() < before / 4) object.fields = new LinkedHashMap<>(object.fields);
  }

  boolean beginContent(CharSequence text, int start, int end, int line) {
    if (root == null) openRoot(Kind.OBJECT, true);
    Frame frame = current();
    if (symbolKeys && start < end && text.charAt(start) == '\u001f') start++;
    boolean scalar = start == end;
    if (scalar && frame.kind == Kind.OBJECT) {
      throw new XaiopSyntaxError(":value scalar Content is only valid at array level", line);
    }
    Node node = frame.node;
    if (node == null) return false;
    boolean covered = frame.covered;
    if (node instanceof ArrayNode array) {
      long index = array.length++;
      if (!covered && !active(array.plan)) return false;
      Plan demand = array.childPlan(indexPart(index));
      if (!covered && !active(demand)) return false;
      if (scalar) {
        if (!covered && !direct(demand)) return false;
        target = array;
        targetIndex = index;
        return true;
      }
      ObjectNode wrapper = new ObjectNode(demand);
      array.put(index, wrapper);
      node = wrapper;
      covered = covered || direct(demand);
    }

    ObjectNode object = (ObjectNode) node;
    String key;
    String singleKey = covered || object.plan == null ? null : object.plan.singleKey;
    if (singleKey != null && matches(singleKey, text, start, end)) {
      key = singleKey;
    } else {
      if (!covered && !object.otherContainers && (singleKey != null || !active(object.plan))) return false;
      key = text.subSequence(start, end).toString();
    }
    if (!covered && !direct(object.childPlan(key))) {
      // A skipped scalar still overwrites a named container and its selected descendants.
      object.remove(key);
      return false;
    }
    target = object;
    targetKey = key;
    return true;
  }

  private static boolean matches(String key, CharSequence text, int start, int end) {
    if (key.length() != end - start) return false;
    for (int i = 0; i < key.length(); i++) {
      if (key.charAt(i) != text.charAt(start + i)) return false;
    }
    return true;
  }

  void endContent(String body, int line) {
    Object value = Parser.parseValue(body, line);
    if (target instanceof ArrayNode array) array.put(targetIndex, value);
    else ((ObjectNode) target).put(targetKey, value);
    target = null;
    targetKey = null;
  }

  void reset() {
    while (depth > 0) popFrame();
    if (root != null) enter(root.kind(), root, false);
  }

  void structure(String text, int line) {
    char head = text.charAt(0);
    if (head == '<') {
      if (text.length() == 1) {
        pop(line);
      } else {
        String key = label(text.substring(1), line);
        pop(line);
        named(key, Kind.OBJECT, line);
      }
    } else if (head == '@') {
      String path = text.substring(1);
      if (Parser.pathHasTypedSegment(path, symbolKeys)) throw unsupported("typed @ path", line);
      List<String> keys = Parser.splitPathSegments(path, line, "@", symbolKeys);
      if (root == null) openRoot(Kind.OBJECT, false);
      reset();
      for (int i = 0; i < keys.size(); i++) {
        String key = keys.get(i);
        // Only the final segment may re-enter an array. Intermediate arrays become objects.
        Node parent = current().node;
        Object existing = i == keys.size() - 1 && parent != null ? parent.get(key) : MISSING;
        named(key, existing instanceof ArrayNode ? Kind.ARRAY : Kind.OBJECT, line);
      }
    } else if (text.equals(">") || text.equals("-")) {
      anonymous(head, line);
    } else if (head == '>') {
      boolean array = text.length() > 2 && text.endsWith("-");
      String name = text.substring(1, text.length() - (array ? 1 : 0));
      if (array) {
        named(label(name, line), Kind.ARRAY, line);
      } else if (name.indexOf('>') < 0) {
        if (name.startsWith("'") && depth > 0 && current().kind == Kind.ARRAY) {
          throw unsupported("addressed >", line);
        }
        named(label(name, line), Kind.OBJECT, line);
      } else {
        String[] parts = name.split(">", -1);
        for (int i = 0; i < parts.length; i++) parts[i] = label(parts[i], line);
        for (String key : parts) named(key, Kind.OBJECT, line);
      }
    } else if ("=!?&+~^%'".indexOf(head) >= 0) {
      throw unsupported(String.valueOf(head), line);
    } else {
      throw new XaiopSyntaxError("Bare Label or unknown line form: " + Json.stringify(text), line);
    }
  }

  private String label(String wireName, int line) {
    String key = LabelEscape.decodeWireLabel(wireName, symbolKeys);
    Parser.assertName(key, line, symbolKeys);
    return key;
  }

  private void openRoot(Kind kind, boolean fragment) {
    root = create(kind, plan, false);
    this.fragment = fragment;
    reset();
  }

  void pop(int line) {
    if (depth <= 1) throw new XaiopSyntaxError("< at Root is illegal", line);
    popFrame();
  }

  private void popFrame() {
    frames.get(--depth).node = null;
  }

  private Frame current() {
    return frames.get(depth - 1);
  }

  private void enter(Kind kind, Node node, boolean covered) {
    if (depth == frames.size()) frames.add(new Frame());
    Frame frame = frames.get(depth++);
    frame.kind = kind;
    frame.node = node;
    frame.covered = covered || (node != null && direct(node.plan));
  }

  private void named(String key, Kind kind, int line) {
    if (root == null) openRoot(Kind.OBJECT, true);
    Frame parent = current();
    if (parent.kind == Kind.ARRAY) {
      throw new XaiopSyntaxError("cannot enter a named child from an array Cursor", line);
    }
    Node child = null;
    if (parent.node instanceof ObjectNode object) {
      Object existing = object.get(key);
      if (existing instanceof Node node && node.kind() == kind) {
        child = node;
      } else {
        child = create(kind, object.childPlan(key), parent.covered);
        object.put(key, child);
        if (object.plan == null || !key.equals(object.plan.singleKey)) object.otherContainers = true;
      }
    }
    enter(kind, child, parent.covered);
  }

  void anonymous(char head, int line) {
    Kind kind = head == '>' ? Kind.OBJECT : Kind.ARRAY;
    if (root == null) {
      openRoot(kind, false);
      return;
    }
    Frame parent = current();
    if (fragment || (parent.kind == Kind.OBJECT && kind == Kind.ARRAY)) {
      String name = kind == Kind.ARRAY ? "array" : "object";
      throw new XaiopSyntaxError("cannot open anonymous " + name + " at this Cursor", line);
    }
    if (parent.kind == Kind.ARRAY) {
      Node child = null;
      if (parent.node instanceof ArrayNode array) {
        long index = array.length++;
        Plan demand = active(array.plan) ? array.childPlan(indexPart(index)) : null;
        if (parent.covered || active(demand)) {
          child = create(kind, demand, parent.covered);
          array.put(index, child);
        }
      }
      // Ordinary @ cannot address this slot. Off-path elements only need a transient frame.
      enter(kind, child, parent.covered);
    }
  }

  private static Node create(Kind kind, Plan plan, boolean covered) {
    return kind == Kind.OBJECT ? new ObjectNode(plan) : new ArrayNode(plan, covered);
  }

  private static boolean direct(Plan plan) {
    return plan != null && plan.direct > 0;
  }

  private static boolean active(Plan plan) {
    return plan != null && plan.active > 0;
  }

  private static XaiopSelectorError unsupported(String operator, int line) {
    return new XaiopSelectorError("unsupported-operator", operator + " requires operators: \"all\"", line);
  }
}
