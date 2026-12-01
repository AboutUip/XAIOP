package io.xaiop;

/** Failure from {@link XaiopByteParser}. {@code code} is the joint error id. */
public class XaiopByteError extends RuntimeException {
  public final String code;
  public final Integer line;

  public XaiopByteError(String message, String code, Integer line) {
    super(line != null ? "line " + line + ": " + message : message);
    this.code = code;
    this.line = line;
  }
}
