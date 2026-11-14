"""Secret redaction applied before persistence (DESIGN §12).

Flags are results, not secrets, and the built-in patterns deliberately do not
match them.
"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

from .errors import RuleConfigError

MAX_PATTERNS = 100
MAX_PATTERN_LEN = 512

BUILTINS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
                re.DOTALL), "<REDACTED-PRIVATE-KEY>"),
    (re.compile(r"eyJ[\w-]+\.[\w-]+\.[\w-]+"), "<REDACTED-JWT>"),
    (re.compile(r"(?i)\bsession=[^;\s\"']+"), "session=<REDACTED>"),
)


class Redactor:
    def __init__(self, patterns: list[str] | None = None) -> None:
        self._extra: list[re.Pattern[str]] = []
        for raw in patterns or []:
            self._extra.append(re.compile(raw))

    def redact(self, text: str) -> str:
        if not isinstance(text, str):
            text = str(text)
        for pattern, repl in BUILTINS:
            text = pattern.sub(repl, text)
        for pattern in self._extra:
            text = pattern.sub("<REDACTED>", text)
        return text

    def redact_lines(self, lines: list[str]) -> list[str]:
        return [self.redact(line) for line in lines]


def load_redactor(path: Path | None) -> Redactor:
    """Load optional `<root>/redaction.yaml`; missing file means built-ins only."""
    if path is None or not path.exists():
        return Redactor()
    raw = path.read_bytes()
    if len(raw) > 64 * 1024:
        raise RuleConfigError("redaction.yaml must be at most 64 KiB", field="redaction.yaml")
    try:
        data = yaml.safe_load(raw)
    except yaml.YAMLError as exc:
        raise RuleConfigError(f"redaction.yaml is not valid YAML: {exc}",
                              field="redaction.yaml") from exc
    if data is None:
        return Redactor()
    if not isinstance(data, dict) or set(data) - {"patterns"}:
        raise RuleConfigError("redaction.yaml must contain only a 'patterns' list",
                              field="redaction.yaml")
    patterns = data.get("patterns", [])
    if not isinstance(patterns, list):
        raise RuleConfigError("patterns must be a list", field="patterns")
    if len(patterns) > MAX_PATTERNS:
        raise RuleConfigError(f"at most {MAX_PATTERNS} patterns", field="patterns")
    for i, pattern in enumerate(patterns):
        if not isinstance(pattern, str) or not pattern:
            raise RuleConfigError("pattern must be a non-empty string", field=f"patterns[{i}]")
        if len(pattern) > MAX_PATTERN_LEN:
            raise RuleConfigError(
                f"pattern must be at most {MAX_PATTERN_LEN} characters",
                field=f"patterns[{i}]",
            )
        try:
            re.compile(pattern)
        except re.error as exc:
            raise RuleConfigError(f"invalid regex: {exc}", field=f"patterns[{i}]") from exc
    return Redactor(patterns)
