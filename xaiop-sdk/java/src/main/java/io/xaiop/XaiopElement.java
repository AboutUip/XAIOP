package io.xaiop;

import java.util.List;

/**
 * Payload. Exactly one of {@code scalar}, {@code object}, or {@code array}. Object fields are an
 * ordered table.
 */
public final class XaiopElement {
  public final String kind;
  public final JsonSlot scalar;
  public final List<Field> object;
  public final List<XaiopElement> array;

  private XaiopElement(String kind, JsonSlot scalar, List<Field> object, List<XaiopElement> array) {
    this.kind = kind;
    this.scalar = scalar;
    this.object = object;
    this.array = array;
  }

  public static XaiopElement scalar(JsonSlot slot) {
    if (slot == null) {
      throw new XaiopEncodeError("scalar slot must be null, boolean, number, or string");
    }
    return new XaiopElement("scalar", slot, null, null);
  }

  public static XaiopElement object(List<Field> fields) {
    return new XaiopElement("object", null, fields, null);
  }

  public static XaiopElement array(List<XaiopElement> elements) {
    return new XaiopElement("array", null, null, elements);
  }

  /** One ordered object field. */
  public static final class Field {
    public final String key;
    public final XaiopElement value;

    public Field(String key, XaiopElement value) {
      this.key = key;
      this.value = value;
    }
  }
}
