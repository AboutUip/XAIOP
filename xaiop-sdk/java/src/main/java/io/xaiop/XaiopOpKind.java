package io.xaiop;

/** Named operation kinds. Statement and change verbs reduce to these. */
public final class XaiopOpKind {
  public static final String APPEND = "append";
  public static final String INSERT_AT = "insert_at";
  public static final String UPDATE = "update";
  public static final String DELETE = "delete";
  public static final String RENAME = "rename";
  public static final String MOVE = "move";
  public static final String COPY = "copy";
  public static final String SELECT = "select";

  private XaiopOpKind() {}
}
