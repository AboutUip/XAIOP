package io.xaiop;

import java.util.List;

/** One line-level operation. */
public final class XaiopOp {
  public final String op;
  public final List<XaiopSegment> path;
  public final List<XaiopSegment> to;
  public final XaiopSelect select;
  public final String address;
  public final Integer index;
  public final String oldName;
  public final String newName;
  public final XaiopElement value;

  public XaiopOp(
      String op,
      List<XaiopSegment> path,
      List<XaiopSegment> to,
      XaiopSelect select,
      String address,
      Integer index,
      String oldName,
      String newName,
      XaiopElement value) {
    this.op = op;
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
