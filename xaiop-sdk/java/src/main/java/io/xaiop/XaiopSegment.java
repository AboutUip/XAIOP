package io.xaiop;

/** One path segment. A key stays a key. An index is {@code ?n}. An address is {@code 'addr}. */
public final class XaiopSegment {
  public final String kind;
  public final String key;
  public final Integer index;
  public final String address;

  private XaiopSegment(String kind, String key, Integer index, String address) {
    this.kind = kind;
    this.key = key;
    this.index = index;
    this.address = address;
  }

  public static XaiopSegment key(String key) {
    return new XaiopSegment("key", key, null, null);
  }

  public static XaiopSegment index(int index) {
    return new XaiopSegment("index", null, index, null);
  }

  public static XaiopSegment address(String address) {
    return new XaiopSegment("address", null, null, address);
  }
}
