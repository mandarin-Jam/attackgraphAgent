"""Domain constants and shared validation.

Visual encoding (DESIGN §5):

* color = process status
* node header icon + label = node type
* every node uses the same rounded rectangle shape
"""

from __future__ import annotations

import re
from datetime import UTC, datetime

VERSION = "0.9.0"

STATUSES = ("success", "fail", "partial", "running", "ready", "abandoned")
RULE_STATUSES = ("success", "partial", "ready")
# Node type ontology.  The seven core types are anchored in published
# taxonomies; the last three are graph-control extensions that have no direct
# CTI equivalent and are marked as such.
#
#   observation   STIX 2.1 Observed Data
#   indicator     STIX 2.1 Indicator
#   asset         STIX 2.1 Infrastructure / Identity
#   action        MITRE ATT&CK Technique / STIX Attack Pattern
#   exploit       Attack-graph exploit node (Louthan/Gonda); ATT&CK + CVE
#   vulnerability STIX 2.1 Vulnerability; CVE / CWE
#   goal          Goal-oriented attack graph node
#   milestone     extension: significance outcome produced by human rules
#   report        STIX 2.1 Report
#   communication extension: multi-agent coordination
NODE_TYPES: dict[str, tuple[str, str, str]] = {
    "observation": ("OBSERVATION", "观测事实/证据", "STIX observed-data"),
    "indicator": ("INDICATOR", "线索/可验证指标", "STIX indicator"),
    "asset": ("ASSET", "主机/服务/身份资产", "STIX infrastructure/identity"),
    "action": ("ACTION", "攻击动作/技术", "MITRE ATT&CK / STIX attack-pattern"),
    "exploit": ("EXPLOIT", "漏洞利用", "Attack-graph exploit node"),
    "vulnerability": ("VULNERABILITY", "漏洞/弱点/根因", "STIX vulnerability / CVE / CWE"),
    "goal": ("GOAL", "攻击目标/子目标", "Goal-oriented attack graph"),
    "milestone": ("MILESTONE", "阶段成果", "extension: significance rule"),
    "report": ("REPORT", "汇总报告", "STIX report"),
    "communication": ("COMMUNICATION", "Agent 通信", "extension: multi-agent"),
}

TYPES = tuple(NODE_TYPES)

# v0.4/v0.5 logs used these names; replay maps them to the canonical ontology.
TYPE_ALIASES = {
    "info": "observation",
    "lead": "indicator",
    "rootcause": "vulnerability",
    "comm": "communication",
    "decision": "observation",
}

TYPE_STYLE: dict[str, str] = {name: spec[0] for name, spec in NODE_TYPES.items()}
EDGE_KINDS = STATUSES

# status -> (stroke, fill, title_color)
STATUS_STYLE: dict[str, tuple[str, str, str]] = {
    "success": ("#39ff14", "#0d1f0d", "#39ff14"),
    "fail": ("#ff4040", "#220d0d", "#ff7a7a"),
    "partial": ("#ffd60a", "#221f0a", "#ffe45c"),
    "running": ("#4da3ff", "#0a1726", "#7dbcff"),
    "ready": ("#9aa0b0", "#15161c", "#c0c5d0"),
    "abandoned": ("#555566", "#000000", "#9a9aa8"),
}

CHAIN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
RULE_ID_RE = re.compile(r"[a-z0-9_-]{1,40}")
# A communication reference points at another task canvas: "chain" or
# "chain/node".  One canvas is one task, so refs are the only cross-task link.
REF_RE = re.compile(
    r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:/[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?"
)

MAX_REFS = 8
MAX_TEXT = 4000
MATCH_TEXT_BYTES = 4096
MAX_NODE_LINES = 200
MAX_LINE_CHARS = 2000


def utc_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def validate_chain_name(name: str) -> str:
    if not isinstance(name, str) or not CHAIN_RE.fullmatch(name):
        raise ValueError("chain name must match [A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
    return name


def validate_node_id(value: str) -> str:
    if not isinstance(value, str) or not ID_RE.fullmatch(value):
        raise ValueError("node id must match [A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
    return value


def validate_kind(value: str, *, field: str = "kind") -> str:
    if not isinstance(value, str) or not ID_RE.fullmatch(value):
        raise ValueError(f"{field} must match [A-Za-z0-9][A-Za-z0-9_.-]{{0,63}}")
    return value


def ensure_status(value: str) -> str:
    if value not in STATUSES:
        raise ValueError(f"invalid status {value!r}; allowed: {list(STATUSES)}")
    return value


def canonical_type(value: str) -> str | None:
    """Resolve legacy v0.4 type names to the canonical ontology."""
    if value in NODE_TYPES:
        return value
    return TYPE_ALIASES.get(value)


def ensure_type(value: str) -> str:
    canonical = canonical_type(value)
    if canonical is None:
        raise ValueError(f"invalid type {value!r}; allowed: {list(TYPES)}")
    return canonical


def ensure_edge_kind(value: str) -> str:
    if value not in EDGE_KINDS:
        raise ValueError(f"invalid edge kind {value!r}; allowed: {list(EDGE_KINDS)}")
    return value


def clamp_text(text: str, limit: int = MAX_TEXT) -> str:
    """Truncate input for matching/persistence, honouring UTF-8 byte limits."""
    if not isinstance(text, str):
        text = str(text)
    encoded = text.encode("utf-8")
    if len(encoded) <= limit:
        return text
    return encoded[:limit].decode("utf-8", "ignore")


def estimate_tokens(text: str) -> int:
    return max(1, (len(text) + 3) // 4)


def status_counts(nodes: list[dict]) -> dict[str, int]:
    counts = {status: 0 for status in STATUSES}
    for node in nodes:
        if node.get("archived"):
            continue
        counts[node["status"]] = counts.get(node["status"], 0) + 1
    return counts
