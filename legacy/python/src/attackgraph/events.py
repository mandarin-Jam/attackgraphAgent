"""Event envelope creation, validation, and canonical serialization."""

from __future__ import annotations

import json

from .errors import OpError
from .model import CHAIN_RE

OPS = (
    "chain.create",
    "node.add",
    "node.update",
    "node.archive",
    "edge.add",
    "milestone.add",
    "observe",
)

ENVELOPE_KEYS = ("v", "seq", "ts", "chain", "agent", "op", "client_event_id", "data")


def new_event(
    *,
    seq: int,
    chain: str,
    agent: str,
    op: str,
    data: dict,
    client_event_id: str | None,
    ts: str,
) -> dict:
    return {
        "v": 1,
        "seq": seq,
        "ts": ts,
        "chain": chain,
        "agent": agent,
        "op": op,
        "client_event_id": client_event_id,
        "data": data,
    }


def validate_envelope(ev: object) -> dict:
    """Validate a decoded log line. Raises OpError with a precise field."""
    if not isinstance(ev, dict):
        raise OpError("event must be a JSON object")
    missing = [k for k in ENVELOPE_KEYS if k not in ev]
    if missing:
        raise OpError(f"missing envelope field(s): {', '.join(missing)}")
    if ev["v"] != 1:
        raise OpError("v must be 1", field="v")
    seq = ev["seq"]
    if not isinstance(seq, int) or isinstance(seq, bool) or seq < 1:
        raise OpError("seq must be a positive integer", field="seq")
    if not isinstance(ev["ts"], str) or not ev["ts"]:
        raise OpError("ts must be a string", field="ts")
    if not isinstance(ev["chain"], str) or not CHAIN_RE.fullmatch(ev["chain"]):
        raise OpError("invalid chain name", field="chain")
    if not isinstance(ev["agent"], str):
        raise OpError("agent must be a string", field="agent")
    if ev["op"] not in OPS:
        raise OpError(f"unknown op: {ev['op']!r}", field="op")
    ceid = ev["client_event_id"]
    if ceid is not None and (not isinstance(ceid, str) or not ceid):
        raise OpError("client_event_id must be a non-empty string or null", field="client_event_id")
    if not isinstance(ev["data"], dict):
        raise OpError("data must be an object", field="data")
    return ev


def dump_event(ev: dict) -> str:
    """Canonical line format: fixed key order, no whitespace, UTF-8."""
    ordered = {key: ev.get(key) for key in ENVELOPE_KEYS}
    return json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))
