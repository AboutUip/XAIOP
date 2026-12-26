package io.xaiop;

import java.util.List;

/** Failure from {@link XaiopSelector}. Stream errors have no subscription path or phase. */
public final class XaiopSelectorError extends RuntimeException {
  public final String code;
  public final int line;
  public final Integer phase;
  public final List<Object> path;

  XaiopSelectorError(String code, String message, int line) {
    this(code, message, line, null, null, null);
  }

  XaiopSelectorError(String code, String message, int line, Throwable cause) {
    this(code, message, line, null, null, cause);
  }

  XaiopSelectorError(String code, String message, XaiopSelector.Context context, Throwable cause) {
    this(code, message, context.line(), context.phase(), context.path(), cause);
  }

  private XaiopSelectorError(String code, String message, int line, Integer phase,
      List<Object> path, Throwable cause) {
    super("line " + line + ": " + message, cause);
    this.code = code;
    this.line = line;
    this.phase = phase;
    this.path = path;
  }
}
