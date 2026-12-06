package io.xaiop;

import java.util.List;

/**
 * Ordered change record. {@code append} appends; {@code insert} inserts an object by index;
 * {@code set} updates.
 */
public final class XaiopChange {
  public final String verb;
  public final List<XaiopSegment> path;
  public final List<XaiopSegment> to;
  public final XaiopSelect select;
  public final String address;
  public final Integer index;
  public final String oldName;
  public final String newName;
  public final XaiopElement value;

  public XaiopChange(
      String verb,
      List<XaiopSegment> path,
      List<XaiopSegment> to,
      XaiopSelect select,
      String address,
      Integer index,
      String oldName,
      String newName,
      XaiopElement value) {
    this.verb = verb;
    this.path = path;
    this.to = to;
    this.select = select;
    this.address = address;
    this.index = index;
    this.oldName = oldName;
    this.newName = newName;
    this.value = value;
  }
}
