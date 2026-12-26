"""XAIOP wire errors."""

from __future__ import annotations

from typing import Literal


XaiopSelectorErrorCode = Literal[
    "unsupported-operator", "utf8", "type", "constant", "handler", "busy", "closed"
]


class XaiopSyntaxError(Exception):
    """Syntax error while parsing XAIOP wire text."""

    def __init__(self, message: str, *, line: int | None = None) -> None:
        if line is not None:
            super().__init__(f"line {line}: {message}")
        else:
            super().__init__(message)
        self.line = line


class XaiopEncodeError(Exception):
    """Error while encoding a value to XAIOP wire."""

    def __init__(self, message: str, *, path: str | None = None) -> None:
        super().__init__(message)
        self.path = path


class XaiopSelectorError(Exception):
    """Selector stream, subscription, or callback failure."""

    def __init__(
        self,
        code: XaiopSelectorErrorCode,
        message: str,
        *,
        line: int,
        phase: int | None = None,
        path: tuple[str | int, ...] | None = None,
        cause: Exception | None = None,
    ) -> None:
        super().__init__(f"line {line}: {message}")
        self.code = code
        self.line = line
        self.phase = phase
        self.path = path
        self.cause = cause
