export type XaiopSelectorErrorCode =
  | "unsupported-operator" | "utf8" | "closed" | "busy"
  | "type" | "constant" | "handler";

export class XaiopSelectorError extends Error {
  readonly code: XaiopSelectorErrorCode;
  readonly line: number;
  readonly phase?: number;
  readonly path?: readonly (string | number)[];

  constructor(code: XaiopSelectorErrorCode, message: string, context: {
    line: number;
    phase?: number;
    path?: readonly (string | number)[];
    cause?: unknown;
  }) {
    super(`line ${context.line}: ${message}`, { cause: context.cause });
    this.name = "XaiopSelectorError";
    this.code = code;
    this.line = context.line;
    this.phase = context.phase;
    this.path = context.path;
  }
}
