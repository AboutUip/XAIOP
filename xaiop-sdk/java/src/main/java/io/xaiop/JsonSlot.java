package io.xaiop;

/**
 * JSON scalar slot. Absence is a missing reference; JSON {@code null} is {@link #jsonNull()},
 * which is not absence.
 */
public final class JsonSlot {
  private static final JsonSlot NULL = new JsonSlot(null);

  private final Object value;

  private JsonSlot(Object value) {
    this.value = value;
  }

  /** JSON {@code null}. */
  public static JsonSlot jsonNull() {
    return NULL;
  }

  /**
   * @param value {@code null}, boolean, number, or string. {@code null} is JSON null.
   */
  public static JsonSlot of(Object value) {
    if (value == null) return NULL;
    if (value instanceof Boolean || value instanceof String || value instanceof Number) {
      return new JsonSlot(value);
    }
    throw new XaiopEncodeError("scalar slot must be null, boolean, number, or string");
  }

  /** The scalar, or {@code null} when this slot is JSON null. */
  public Object value() {
    return value;
  }
}
