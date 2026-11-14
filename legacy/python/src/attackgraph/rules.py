"""Manual significance rules (DESIGN §9).

The only policy layer in the system: humans declare what counts as a key
outcome.  Rules are validated once per chain per daemon process.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

import yaml

from .errors import RuleConfigError
from .model import MATCH_TEXT_BYTES, RULE_ID_RE, RULE_STATUSES, validate_kind

MAX_FILE_BYTES = 64 * 1024
MAX_RULES = 50
MAX_PATTERN_LEN = 512
MAX_MATCHES = 10
MAX_TITLE = 200
RULE_KEYS = {
    "id", "description", "match", "flags", "kind", "title",
    "status", "dedupe", "stop", "max_matches",
    # Legacy v0.8 field; accepted and ignored now that lanes are gone.
    "lane",
}
_PLACEHOLDER = re.compile(r"\{([^{}]*)\}")


@dataclass(frozen=True)
class Rule:
    id: str
    kind: str
    pattern: re.Pattern[str]
    title: str
    status: str
    dedupe: str
    stop: bool
    max_matches: int
    description: str = ""


@dataclass(frozen=True)
class RuleSet:
    rules: tuple[Rule, ...] = ()

    @property
    def ids(self) -> list[str]:
        return [r.id for r in self.rules]


def _strict_loader() -> type[yaml.SafeLoader]:
    class StrictLoader(yaml.SafeLoader):
        pass

    def construct_mapping(loader, node, deep=False):
        mapping = {}
        for key_node, value_node in node.value:
            key = loader.construct_object(key_node, deep=deep)
            if key in mapping:
                raise yaml.constructor.ConstructorError(
                    "while constructing a mapping", node.start_mark,
                    f"found duplicate key {key!r}", key_node.start_mark,
                )
            mapping[key] = loader.construct_object(value_node, deep=deep)
        return mapping

    StrictLoader.add_constructor(
        yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, construct_mapping
    )
    return StrictLoader


def _err(field: str, message: str) -> RuleConfigError:
    return RuleConfigError(message, field=field)


def _check_placeholders(template: str, pattern: re.Pattern[str], field: str) -> None:
    spans: list[tuple[int, int]] = []
    for match in _PLACEHOLDER.finditer(template):
        name = match.group(1)
        spans.append(match.span())
        if name == "match" or name in ("kind", "rule", "lane", "node"):
            continue
        if name.startswith("g:"):
            group = name[2:]
            if group not in pattern.groupindex:
                raise _err(field, f"unknown named group in placeholder: {{{name}}}")
            continue
        if re.fullmatch(r"g[1-9]", name):
            index = int(name[1:])
            if index > pattern.groups:
                raise _err(field, f"placeholder {{{name}}} refers to a nonexistent group")
            continue
        raise _err(field, f"unknown placeholder: {{{name}}}")
    rest = template
    for start, end in reversed(spans):
        rest = rest[:start] + rest[end:]
    if "{" in rest or "}" in rest:
        raise _err(field, "unbalanced or unsupported braces in title template")


def _compile_flags(raw: object, field: str) -> tuple[int, str]:
    if raw is None:
        return 0, ""
    if not isinstance(raw, str):
        raise _err(field, "flags must be a string")
    if any(ch not in "ims" for ch in raw) or len(set(raw)) != len(raw):
        raise _err(field, "flags may only contain i, m, s (each once)")
    value = 0
    if "i" in raw:
        value |= re.IGNORECASE
    if "m" in raw:
        value |= re.MULTILINE
    if "s" in raw:
        value |= re.DOTALL
    return value, raw


def _parse_rule(raw: object, index: int) -> Rule:
    base = f"rules[{index}]"
    if not isinstance(raw, dict):
        raise _err(base, "rule must be a mapping")
    unknown = set(raw) - RULE_KEYS
    if unknown:
        raise _err(base, f"unknown field(s): {', '.join(sorted(unknown))}")

    rule_id = raw.get("id")
    if not isinstance(rule_id, str) or not RULE_ID_RE.fullmatch(rule_id):
        raise _err(f"{base}.id", "id must match [a-z0-9_-]{1,40}")

    match = raw.get("match")
    if not isinstance(match, str) or not match:
        raise _err(f"{base}.match", "match is required")
    if len(match) > MAX_PATTERN_LEN:
        raise _err(f"{base}.match", f"match must be at most {MAX_PATTERN_LEN} characters")
    flags_value, _ = _compile_flags(raw.get("flags"), f"{base}.flags")
    try:
        pattern = re.compile(match, flags_value)
    except re.error as exc:
        raise _err(f"{base}.match", f"invalid regex: {exc}") from exc

    kind = raw.get("kind")
    if not isinstance(kind, str) or not kind:
        raise _err(f"{base}.kind", "kind is required")
    try:
        kind = validate_kind(kind, field=f"{base}.kind")
    except ValueError as exc:
        raise _err(f"{base}.kind", str(exc)) from exc

    description = raw.get("description", "")
    if not isinstance(description, str):
        raise _err(f"{base}.description", "description must be a string")

    title = raw.get("title")
    if title is None:
        title = "{kind}: {match}"
    if not isinstance(title, str):
        raise _err(f"{base}.title", "title must be a string")
    if len(title) > MAX_TITLE:
        raise _err(f"{base}.title", f"title must be at most {MAX_TITLE} characters")
    _check_placeholders(title, pattern, f"{base}.title")

    # `lane` is a legacy field from the lane-based design; ignored.
    status = raw.get("status", "success")
    if status not in RULE_STATUSES:
        raise _err(f"{base}.status", f"status must be one of {list(RULE_STATUSES)}")

    dedupe = raw.get("dedupe", "match")
    if dedupe not in ("match", "none"):
        raise _err(f"{base}.dedupe", "dedupe must be 'match' or 'none'")

    stop = raw.get("stop", True)
    if not isinstance(stop, bool):
        raise _err(f"{base}.stop", "stop must be a boolean")

    max_matches = raw.get("max_matches", 1)
    if isinstance(max_matches, bool) or not isinstance(max_matches, int):
        raise _err(f"{base}.max_matches", "max_matches must be an integer")
    if not 1 <= max_matches <= MAX_MATCHES:
        raise _err(f"{base}.max_matches", f"max_matches must be between 1 and {MAX_MATCHES}")

    return Rule(
        id=rule_id, kind=kind, pattern=pattern, title=title,
        status=status, dedupe=dedupe, stop=stop, max_matches=max_matches,
        description=description,
    )


def parse_rules(raw_text: str) -> RuleSet:
    raw_bytes = raw_text.encode("utf-8")
    if len(raw_bytes) > MAX_FILE_BYTES:
        raise _err("significance.yaml", f"file must be at most {MAX_FILE_BYTES} bytes")
    try:
        data = yaml.load(raw_text, Loader=_strict_loader())  # noqa: S506 - SafeLoader subclass
    except yaml.YAMLError as exc:
        raise _err("significance.yaml", f"invalid YAML: {exc}") from exc
    if not isinstance(data, dict):
        raise _err("significance.yaml", "top level must be a mapping")
    unknown = set(data) - {"version", "rules"}
    if unknown:
        raise _err("significance.yaml", f"unknown top-level field(s): {', '.join(sorted(unknown))}")
    version = data.get("version")
    if isinstance(version, bool) or version != 1:
        raise _err("version", "version must be 1")
    rules_raw = data.get("rules")
    if not isinstance(rules_raw, list):
        raise _err("rules", "rules must be a list")
    if len(rules_raw) > MAX_RULES:
        raise _err("rules", f"at most {MAX_RULES} rules")
    rules = [_parse_rule(item, i) for i, item in enumerate(rules_raw)]
    seen: set[str] = set()
    for rule in rules:
        if rule.id in seen:
            raise _err("rules", f"duplicate rule id: {rule.id}")
        seen.add(rule.id)
    return RuleSet(tuple(rules))


def load_rules(path: Path | None) -> RuleSet:
    """Missing file is valid: no rules, no automatic detection."""
    if path is None or not path.exists():
        return RuleSet()
    try:
        if path.stat().st_size > MAX_FILE_BYTES:
            raise _err("significance.yaml", f"file must be at most {MAX_FILE_BYTES} bytes")
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        raise _err("significance.yaml", "file must be UTF-8") from exc
    except OSError as exc:
        raise _err("significance.yaml", f"cannot read rules: {exc}") from exc
    return parse_rules(text)


def _render(template: str, match: re.Match[str], rule: Rule,
            node_id: str) -> str:
    def repl(found: re.Match[str]) -> str:
        name = found.group(1)
        if name == "match":
            return match.group(0)
        if name == "kind":
            return rule.kind
        if name == "rule":
            return rule.id
        if name == "lane":
            return "-"  # legacy placeholder kept for old configs
        if name == "node":
            return node_id
        if name.startswith("g:"):
            value = match.groupdict().get(name[2:])
            return value or ""
        index = int(name[1:])
        try:
            value = match.group(index)
        except IndexError:
            value = None
        return value or ""

    return _PLACEHOLDER.sub(repl, template)


def evaluate(
    rule_set: RuleSet,
    text: str,
    *,
    trigger_node_id: str | None,
    existing_keys: set[str],
) -> list[dict]:
    """Match `text` against rules in file order (DESIGN §9.5)."""
    if not rule_set.rules:
        return []
    encoded = (text or "").encode("utf-8")[:MATCH_TEXT_BYTES]
    text = encoded.decode("utf-8", "ignore")
    keys = set(existing_keys)
    specs: list[dict] = []

    for rule in rule_set.rules:
        matches = list(rule.pattern.finditer(text))[: rule.max_matches]
        if not matches:
            continue
        for found in matches:
            value = found.group(0)
            key = f"{rule.kind}:{value}"
            if rule.dedupe == "match" and key in keys:
                continue
            node_name = trigger_node_id or "observation"
            title = _render(rule.title, found, rule, node_name)
            specs.append({
                "title": title,
                "status": rule.status,
                "significance": {"kind": rule.kind, "value": value, "rule_id": rule.id},
                "trigger": trigger_node_id,
            })
            keys.add(key)
        if rule.stop:
            break
    return specs
