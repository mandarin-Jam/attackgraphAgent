"""Deterministic state projection (DESIGN §7).

`apply_op` validates one operation against the current state and mutates it.
It knows nothing about rules, rendering, or I/O; the store composes batches.

A chain is one task canvas.  There are no lanes: nodes belong to the chain
itself, and cross-task information is carried by `communication` nodes whose
`refs` point at other chains (or chains/nodes).
"""

from __future__ import annotations

import copy

from .errors import OpError
from .model import (
    MAX_LINE_CHARS,
    MAX_NODE_LINES,
    MAX_REFS,
    REF_RE,
    ensure_edge_kind,
    ensure_status,
    ensure_type,
    validate_kind,
    validate_node_id,
)

PUBLIC_STATE_KEYS = ("chain", "title", "agent", "nodes", "edges", "revision")


def blank_chain(chain: str) -> dict:
    return {
        "chain": chain,
        "title": chain,
        "agent": "",
        "nodes": [],
        "edges": [],
        "observations": [],
        "revision": 0,
        "_created": False,
        "_next_id": 1,
        "_client_ids": set(),
        "_significance_keys": set(),
    }


def snapshot(state: dict) -> dict:
    """Public, JSON-serializable projection."""
    return {
        "chain": state["chain"],
        "title": state["title"],
        "agent": state["agent"],
        "nodes": copy.deepcopy(state["nodes"]),
        "edges": copy.deepcopy(state["edges"]),
        "revision": state["revision"],
    }


def renderable_nodes(state: dict) -> list[dict]:
    return [n for n in state["nodes"] if not n.get("archived")]


def _require_state_created(state: dict, op: str) -> None:
    if not state["_created"]:
        raise OpError("chain has not been created; call graph_open first", field="chain")


def _lines(value: object, field: str = "data.lines") -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
        raise OpError("lines must be a list of strings", field=field)
    if len(value) > MAX_NODE_LINES:
        raise OpError(f"at most {MAX_NODE_LINES} lines", field=field)
    return [x[:MAX_LINE_CHARS] for x in value]


def _title(value: object, field: str = "data.title") -> str:
    if not isinstance(value, str) or not value.strip():
        raise OpError("title must be a non-empty string", field=field)
    return value[:MAX_LINE_CHARS]


def _refs(value: object, node_type: str, field: str = "data.refs") -> list[str]:
    """Validate cross-canvas references carried by a communication node."""
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
        raise OpError("refs must be a list of strings", field=field)
    if len(value) > MAX_REFS:
        raise OpError(f"at most {MAX_REFS} refs", field=field)
    if value and node_type != "communication":
        raise OpError("refs are only allowed on communication nodes", field=field)
    out: list[str] = []
    for item in value:
        if not REF_RE.fullmatch(item):
            raise OpError(
                "ref must be 'chain' or 'chain/node' using "
                "[A-Za-z0-9][A-Za-z0-9_.-]{0,63}",
                field=field,
            )
        if item not in out:
            out.append(item)
    return out


def _find(state: dict, node_id: str) -> dict | None:
    return next((n for n in state["nodes"] if n["id"] == node_id), None)


def alloc_node_id(state: dict) -> str:
    while True:
        candidate = f"N{state['_next_id']}"
        state["_next_id"] += 1
        if _find(state, candidate) is None:
            return candidate


def alloc_milestone_id(state: dict, kind: str) -> str:
    base = "FLAG" if kind == "flag" else "MS"
    if base == "FLAG":
        candidate, index = "FLAG", 2
    else:
        candidate, index = "MS1", 2
    while _find(state, candidate) is not None:
        candidate = f"{base}{index}" if base == "MS" else f"FLAG{index}"
        index += 1
    return candidate


def _significance_keys(state: dict) -> set[str]:
    return {f"{n['significance']['kind']}:{n['significance']['value']}"
            for n in state["nodes"]
            if n.get("significance")}


def apply_event(state: dict, ev: dict, ctx: dict | None = None) -> dict:
    """Execute one event's data against `state`; return per-event info."""
    info = apply_op(state, ev["op"], ev["data"], ctx=ctx)
    state["revision"] = ev["seq"]
    if ev.get("client_event_id"):
        state["_client_ids"].add(ev["client_event_id"])
    return info


def apply_op(
    state: dict, op: str, data: dict, *, ctx: dict | None = None
) -> dict:
    """Apply a single op. Returns {"changed", "ids", "node_texts", "observe_text"}."""
    if not isinstance(data, dict):
        raise OpError("data must be an object", field="data")
    ctx = ctx if ctx is not None else {}
    info: dict = {"op": op, "changed": False, "ids": [], "node_texts": [],
                  "observe_text": None, "milestone_specs": []}

    if op == "chain.create":
        _apply_chain_create(state, data, info)

    elif op == "node.add":
        _require_state_created(state, op)
        _apply_node_add(state, data, info, ctx)

    elif op == "node.update":
        _require_state_created(state, op)
        _apply_node_update(state, data, info)

    elif op == "node.archive":
        _require_state_created(state, op)
        _apply_node_archive(state, data, info)

    elif op == "edge.add":
        _require_state_created(state, op)
        _apply_edge_add(state, data, info)

    elif op == "milestone.add":
        _require_state_created(state, op)
        _apply_milestone_add(state, data, info)

    elif op == "observe":
        _require_state_created(state, op)
        _apply_observe(state, data, info)

    else:
        raise OpError(f"unknown op: {op!r}", field="op")

    validate_state(state)
    return info


def _apply_chain_create(state: dict, data: dict, info: dict) -> None:
    title = data.get("title")
    agent = data.get("agent")
    if title is not None and (not isinstance(title, str) or not title.strip()):
        raise OpError("title must be a non-empty string", field="data.title")
    if agent is not None and not isinstance(agent, str):
        raise OpError("agent must be a string", field="data.agent")

    if not state["_created"]:
        state["_created"] = True
        state["title"] = title or state["chain"]
        state["agent"] = agent or state["agent"]
        info["changed"] = True
        return

    changed = False
    if title is not None and title != state["title"]:
        state["title"] = title
        changed = True
    if agent is not None and agent != state["agent"] and agent:
        state["agent"] = agent
        changed = True
    info["changed"] = changed


def _apply_node_add(state: dict, data: dict, info: dict, ctx: dict) -> None:
    try:
        node_type = ensure_type(data.get("type"))
    except ValueError as exc:
        raise OpError(str(exc), field="data.type") from exc
    try:
        status = ensure_status(data.get("status"))
    except ValueError as exc:
        raise OpError(str(exc), field="data.status") from exc
    title = _title(data.get("title"))
    lines = _lines(data.get("lines"))
    refs = _refs(data.get("refs"), node_type)
    node_id = data.get("id")
    if node_id is None or node_id == "":
        node_id = alloc_node_id(state)
    else:
        try:
            node_id = validate_node_id(node_id)
        except ValueError as exc:
            raise OpError(str(exc), field="data.id") from exc
        if _find(state, node_id) is not None:
            raise OpError(f"duplicate node id: {node_id}", field="data.id")

    node = {
        "id": node_id,
        "type": node_type,
        "status": status,
        "title": title,
        "lines": lines,
        "refs": refs,
        "significance": None,
        "archived": False,
    }

    after = data.get("after")
    if after:
        if _find(state, after) is None:
            raise OpError(f"after node not found: {after}", field="data.after")
        anchor = ctx.get("anchor_tail", {}).get(after, after)
        idx = next(i for i, n in enumerate(state["nodes"]) if n["id"] == anchor)
        state["nodes"].insert(idx + 1, node)
        if ctx is not None:
            ctx.setdefault("anchor_tail", {})[after] = node_id
        # Canonicalize the anchor so replay after a restart reproduces the
        # same order even when several nodes share one anchor in a batch.
        data["after"] = anchor
    else:
        state["nodes"].append(node)

    info["changed"] = True
    info["ids"].append(node_id)
    info["node_texts"].append((node_id, f"{title}\n" + "\n".join(lines)))


def _apply_node_update(state: dict, data: dict, info: dict) -> None:
    node_id = data.get("id")
    if not isinstance(node_id, str) or not node_id:
        raise OpError("id is required", field="data.id")
    node = _find(state, node_id)
    if node is None:
        raise OpError(f"node not found: {node_id}", field="data.id")
    fields = [k for k in ("status", "type", "title", "lines", "refs") if k in data]
    if not fields:
        raise OpError(
            "node.update requires at least one of status/type/title/lines/refs",
            field="data",
        )

    changed = False
    text_changed = False
    if "status" in data:
        try:
            status = ensure_status(data["status"])
        except ValueError as exc:
            raise OpError(str(exc), field="data.status") from exc
        if status != node["status"]:
            node["status"] = status
            changed = True
    if "type" in data:
        try:
            node_type = ensure_type(data["type"])
        except ValueError as exc:
            raise OpError(str(exc), field="data.type") from exc
        if node_type != node["type"]:
            node["type"] = node_type
            changed = True
    if node["type"] != "communication" and node.get("refs"):
        raise OpError("refs are only allowed on communication nodes",
                      field="data.refs")
    if "title" in data:
        title = _title(data["title"])
        if title != node["title"]:
            node["title"] = title
            changed = text_changed = True
    if "lines" in data:
        lines = _lines(data["lines"])
        if lines != node["lines"]:
            node["lines"] = lines
            changed = text_changed = True
    if "refs" in data:
        refs = _refs(data.get("refs"), node["type"], field="data.refs")
        if refs != node.get("refs", []):
            node["refs"] = refs
            changed = True

    info["changed"] = changed
    info["ids"].append(node_id)
    if text_changed and not node["archived"]:
        info["node_texts"].append(
            (node_id, f"{node['title']}\n" + "\n".join(node["lines"]))
        )


def _apply_node_archive(state: dict, data: dict, info: dict) -> None:
    node_id = data.get("id")
    if not isinstance(node_id, str) or not node_id:
        raise OpError("id is required", field="data.id")
    node = _find(state, node_id)
    if node is None:
        raise OpError(f"node not found: {node_id}", field="data.id")
    reason = data.get("reason")
    if reason is not None and not isinstance(reason, str):
        raise OpError("reason must be a string", field="data.reason")
    if not node["archived"]:
        node["archived"] = True
        info["changed"] = True
    info["ids"].append(node_id)


def _apply_edge_add(state: dict, data: dict, info: dict) -> None:
    src, dst = data.get("from"), data.get("to")
    if not isinstance(src, str) or not isinstance(dst, str):
        raise OpError("from and to are required", field="data.from")
    a, b = _find(state, src), _find(state, dst)
    if a is None:
        raise OpError(f"from node not found: {src}", field="data.from")
    if b is None:
        raise OpError(f"to node not found: {dst}", field="data.to")
    if src == dst:
        raise OpError("self edges are not allowed", field="data.to")
    # Edges stay inside one canvas.  Cross-canvas information is carried by a
    # communication node's refs, not by an edge.

    kind_raw = data.get("kind", "success")
    try:
        kind = ensure_edge_kind(kind_raw)
    except ValueError as exc:
        raise OpError(str(exc), field="data.kind") from exc
    style = data.get("style", "")
    if style not in ("", "dashed"):
        raise OpError("style must be '' or 'dashed'", field="data.style")
    label = data.get("label", "")
    if label is None:
        label = ""
    if not isinstance(label, str):
        raise OpError("label must be a string", field="data.label")

    info["ids"].extend([src, dst])
    if any(e["from"] == src and e["to"] == dst for e in state["edges"]):
        return
    state["edges"].append(
        {"from": src, "to": dst, "kind": kind, "label": label, "style": style}
    )
    info["changed"] = True


def _apply_milestone_add(state: dict, data: dict, info: dict) -> None:
    title = _title(data.get("title"))
    sig = data.get("significance")
    if not isinstance(sig, dict):
        raise OpError("significance object is required", field="data.significance")
    kind = sig.get("kind")
    value = sig.get("value")
    if not isinstance(kind, str) or not kind:
        raise OpError("significance.kind is required", field="data.significance.kind")
    try:
        kind = validate_kind(kind, field="significance.kind")
    except ValueError as exc:
        raise OpError(str(exc), field="data.significance.kind") from exc
    if not isinstance(value, str) or not value:
        raise OpError("significance.value is required", field="data.significance.value")
    rule_id = sig.get("rule_id")
    if rule_id is not None:
        if not isinstance(rule_id, str) or not rule_id:
            raise OpError("significance.rule_id must be a string",
                          field="data.significance.rule_id")

    try:
        status = ensure_status(data.get("status", "success"))
    except ValueError as exc:
        raise OpError(str(exc), field="data.status") from exc
    evidence = data.get("evidence")
    if evidence is not None and not isinstance(evidence, str):
        raise OpError("evidence must be a string", field="data.evidence")

    node_id = data.get("id")
    if node_id:
        try:
            node_id = validate_node_id(node_id)
        except ValueError as exc:
            raise OpError(str(exc), field="data.id") from exc
        if _find(state, node_id) is not None:
            raise OpError(f"duplicate node id: {node_id}", field="data.id")
    else:
        node_id = alloc_milestone_id(state, kind)

    lines = _lines(data.get("lines"))
    evidence_node = _find(state, evidence) if evidence else None
    if evidence and evidence_node is None:
        lines.append(f"evidence: {evidence}")

    node = {
        "id": node_id,
        "type": "milestone",
        "status": status,
        "title": title,
        "lines": lines,
        "refs": [],
        "significance": {"kind": kind, "value": value, "rule_id": rule_id},
        "archived": False,
    }
    state["nodes"].append(node)
    state["_significance_keys"].add(f"{kind}:{value}")
    if evidence_node is not None:
        state["edges"].append({"from": evidence_node["id"], "to": node_id,
                               "kind": "success", "label": "", "style": ""})
    info["changed"] = True
    info["ids"].append(node_id)
    info["milestone_specs"].append({"id": node_id, "kind": kind, "value": value,
                                    "title": title})


def _apply_observe(state: dict, data: dict, info: dict) -> None:
    kind = data.get("kind")
    if not isinstance(kind, str) or not kind.strip():
        raise OpError("kind is required", field="data.kind")
    if len(kind) > 64:
        raise OpError("kind must be at most 64 characters", field="data.kind")
    summary = data.get("summary")
    if not isinstance(summary, str):
        raise OpError("summary must be a string", field="data.summary")
    state["observations"].append(
        {"kind": kind, "summary": summary[:MAX_LINE_CHARS], "agent": data.get("_agent", "")}
    )
    state["observations"] = state["observations"][-200:]
    info["changed"] = True
    info["observe_text"] = f"{kind}\n{summary}"


def validate_state(state: dict) -> None:
    """Check projection invariants after every op."""
    seen: set[str] = set()
    for node in state["nodes"]:
        if node["id"] in seen:
            raise OpError(f"duplicate node id: {node['id']}")
        seen.add(node["id"])
        if node.get("refs") and node["type"] != "communication":
            raise OpError(f"refs on non-communication node: {node['id']}")
        for ref in node.get("refs", []):
            if not REF_RE.fullmatch(ref):
                raise OpError(f"invalid ref on node {node['id']}: {ref!r}")
        if node["significance"] is not None and node["type"] != "milestone":
            raise OpError(f"significance on non-milestone node: {node['id']}")
    for edge in state["edges"]:
        if edge["from"] not in seen or edge["to"] not in seen:
            raise OpError("edge endpoint does not exist")


def significance_keys(state: dict) -> set[str]:
    """All kind:value pairs already represented by milestones."""
    return _significance_keys(state)


def replay(chain: str, events: list[dict], *, on_error=None) -> dict:
    """Rebuild a chain projection from already-validated events."""
    state = blank_chain(chain)
    for ev in events:
        try:
            apply_event(state, ev)
        except OpError as exc:
            if on_error is None:
                raise
            on_error(ev, exc)
    return state
