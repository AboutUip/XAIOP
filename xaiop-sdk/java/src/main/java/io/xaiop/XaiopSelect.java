package io.xaiop;

/** Array selection written after the cursor is on that array. */
public final class XaiopSelect {
  public final String kind;
  public final Integer index;
  public final Integer start;
  public final Integer end;
  public final String address;
  public final String key;
  public final JsonSlot value;

  private XaiopSelect(
      String kind,
      Integer index,
      Integer start,
      Integer end,
      String address,
      String key,
      JsonSlot value) {
    this.kind = kind;
    this.index = index;
    this.start = start;
    this.end = end;
    this.address = address;
    this.key = key;
    this.value = value;
  }

  public static XaiopSelect index(int index) {
    return new XaiopSelect("index", index, null, null, null, null, null);
  }

  public static XaiopSelect range(int start, int end) {
    return new XaiopSelect("range", null, start, end, null, null, null);
  }

  public static XaiopSelect last() {
    return new XaiopSelect("last", null, null, null, null, null, null);
  }

  public static XaiopSelect address(String address) {
    return new XaiopSelect("address", null, null, null, address, null, null);
  }

  public static XaiopSelect field(String key, JsonSlot value) {
    return new XaiopSelect("field", null, null, null, null, key, value);
  }
}
