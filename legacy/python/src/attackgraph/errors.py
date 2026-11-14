"""Typed errors with machine-readable codes and field paths."""

from __future__ import annotations


class GraphError(Exception):
    """Base class for all expected, user-facing failures."""

    code = "graph_error"

    def __init__(self, message: str, *, field: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.field = field

    def __str__(self) -> str:  # pragma: no cover - trivial
        return f"{self.field}: {self.message}" if self.field else self.message

    def as_dict(self) -> dict:
        out: dict[str, str] = {"code": self.code, "message": self.message}
        if self.field:
            out["field"] = self.field
        return out


class OpError(GraphError):
    """An event operation failed validation or violates a projection invariant."""

    code = "invalid_event"


class RuleConfigError(GraphError):
    """significance.yaml is missing, malformed, or violates a constraint."""

    code = "invalid_rules"


class ChainNotFound(GraphError):
    code = "chain_not_found"


class RevisionConflict(GraphError):
    code = "revision_not_cached"
