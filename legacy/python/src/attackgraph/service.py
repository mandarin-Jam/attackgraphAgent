"""Tool-level semantics shared by MCP (stdio/HTTP) and REST."""

from __future__ import annotations

import os
from pathlib import Path

from .errors import OpError, RevisionConflict
from .render_md import render_snapshot
from .render_svg import render_svg
from .store import GraphStore

NODE_FIELDS = ("id", "type", "status", "title", "lines", "refs", "after")
EDGE_FIELDS = ("from", "to", "kind", "label", "style")


def _as_nodes(nodes: object) -> list[dict]:
    if nodes is None:
        return []
    if not isinstance(nodes, list):
        raise OpError("nodes must be a list", field="nodes")
    out = []
    for i, node in enumerate(nodes):
        if not isinstance(node, dict):
            raise OpError("node must be an object", field=f"nodes[{i}]")
        out.append({key: node[key] for key in NODE_FIELDS if key in node})
    return out


def _as_edges(edges: object) -> list[dict]:
    if edges is None:
        return []
    if not isinstance(edges, list):
        raise OpError("edges must be a list", field="edges")
    out = []
    for i, edge in enumerate(edges):
        if not isinstance(edge, dict):
            raise OpError("edge must be an object", field=f"edges[{i}]")
        entry = {key: edge[key] for key in EDGE_FIELDS if key in edge}
        if "from" not in entry and "from_" in edge:
            entry["from"] = edge["from_"]
        if "from" not in entry or "to" not in entry:
            raise OpError("edge requires from and to", field=f"edges[{i}]")
        out.append(entry)
    return out


def _summary_node_id(state: dict) -> str:
    used = {node["id"] for node in state["nodes"]}
    index = 1
    while f"SUM{index}" in used:
        index += 1
    return f"SUM{index}"


class GraphService:
    def __init__(self, store: GraphStore) -> None:
        self.store = store
        self.root = store.root
        self._svg_cache: dict[str, tuple[int, bytes]] = {}

    # ------------------------------------------------------------------ tools
    async def open(self, chain: str, *, title: str | None = None,
                   agent: str = "") -> dict:
        return await self.store.open_chain(chain, title=title, agent=agent)

    async def summary(self, chain: str, agent: str, *, title: str,
                      lines: list[str] | None = None, status: str = "success",
                      node_ids: list[str] | None = None,
                      client_event_id: str | None = None) -> dict:
        """Close a task canvas with one atomic batch: create a REPORT node and
        connect the task's frontier nodes to it.  No lane is involved."""
        state = self.store.require(chain)
        if self.store.is_duplicate(chain, client_event_id):
            return {
                "chain": chain, "revision": state["revision"], "duplicates": 1,
                "ids": [], "changed": [], "milestones": [], "warnings": [],
                "summary_id": None,
            }
        visible = [n for n in state["nodes"] if not n.get("archived")]
        if node_ids is None or node_ids == []:
            # Summarize this task's work nodes, not earlier summaries.
            node_ids = [n["id"] for n in visible if n["type"] != "report"]
            if not node_ids:
                node_ids = [n["id"] for n in visible]
        if not isinstance(node_ids, list) or not node_ids:
            raise OpError("there is nothing to summarize yet", field="node_ids")
        if not all(isinstance(item, str) and item for item in node_ids):
            raise OpError("node_ids must contain node ids", field="node_ids")
        if len(set(node_ids)) != len(node_ids):
            raise OpError("node_ids must be unique", field="node_ids")
        known = {n["id"]: n for n in state["nodes"]}
        missing = [node_id for node_id in node_ids if node_id not in known]
        if missing:
            raise OpError(f"node not found: {missing[0]}", field="node_ids")

        # Frontier = selected nodes with no outgoing edge inside the selection.
        # Connect only those to the summary for a clean fan-in.
        member = set(node_ids)
        frontier = [
            node_id for node_id in node_ids
            if not any(edge["from"] == node_id and edge["to"] in member
                       for edge in state["edges"])
        ]
        if not frontier:
            frontier = [node_ids[-1]]

        summary_id = _summary_node_id(state)
        node_data: dict = {
            "id": summary_id,
            "type": "report",
            "status": status,
            "title": title,
        }
        if lines is not None:
            node_data["lines"] = lines
        ops = [{"op": "node.add", "data": node_data}]
        ops += [{"op": "edge.add",
                 "data": {"from": node_id, "to": summary_id, "kind": "success"}}
                for node_id in frontier]
        result = await self.store.submit(chain, agent, ops, client_event_id)
        result["summary_id"] = None if result.get("duplicates") else summary_id
        return result

    def status(self, chain: str) -> dict:
        return self.store.context(chain)

    async def add(self, chain: str, agent: str, *, nodes: object = None,
                  edges: object = None, client_event_id: str | None = None) -> dict:
        node_list = _as_nodes(nodes)
        edge_list = _as_edges(edges)
        if not node_list and not edge_list:
            raise OpError("graph_add requires nodes and/or edges", field="nodes")
        ops = [{"op": "node.add", "data": node} for node in node_list]
        ops += [{"op": "edge.add", "data": edge} for edge in edge_list]
        return await self.store.submit(chain, agent, ops, client_event_id)

    async def update(self, chain: str, agent: str, node_id: str, *,
                     status: str | None = None, type: str | None = None,
                     title: str | None = None, lines: list[str] | None = None,
                     refs: list[str] | None = None,
                     client_event_id: str | None = None) -> dict:
        data: dict = {"id": node_id}
        if status is not None:
            data["status"] = status
        if type is not None:
            data["type"] = type
        if title is not None:
            data["title"] = title
        if lines is not None:
            data["lines"] = lines
        if refs is not None:
            data["refs"] = refs
        if len(data) == 1:
            raise OpError(
                "graph_update requires status, type, title, lines, or refs",
                field="status")
        return await self.store.submit(
            chain, agent, [{"op": "node.update", "data": data}], client_event_id
        )

    async def archive(self, chain: str, agent: str, node_id: str,
                      reason: str | None = None,
                      client_event_id: str | None = None) -> dict:
        data: dict = {"id": node_id}
        if reason:
            data["reason"] = reason
        return await self.store.submit(
            chain, agent, [{"op": "node.archive", "data": data}], client_event_id
        )

    async def milestone(self, chain: str, agent: str, *, title: str, kind: str,
                        value: str, evidence: str | None = None,
                        client_event_id: str | None = None) -> dict:
        data: dict = {
            "title": title,
            "significance": {"kind": kind, "value": value},
            "evidence": evidence,
        }
        result = await self.store.submit(
            chain, agent, [{"op": "milestone.add", "data": data}], client_event_id
        )
        if result.get("milestones"):
            result["id"] = result["milestones"][0]["id"]
        else:
            result["id"] = result["ids"][-1] if result["ids"] else None
        return result

    async def observe(self, chain: str, agent: str, *, kind: str, summary: str,
                      client_event_id: str | None = None) -> dict:
        result = await self.store.submit(
            chain, agent,
            [{"op": "observe", "data": {"kind": kind, "summary": summary}}],
            client_event_id,
        )
        result["detections"] = result.get("milestones", [])
        return result

    # ---------------------------------------------------------------- outputs
    def snapshot(self, chain: str, *, max_tokens: int = 2000, fmt: str = "md"):
        projection = self.store.render_projection(chain)
        if fmt == "json":
            return projection
        return render_snapshot(projection, max_tokens=max_tokens)

    def svg(self, chain: str, revision: int | None = None) -> bytes:
        projection = self.store.render_projection(chain)
        current = projection["revision"]
        if revision is None or revision == current:
            cached = self._svg_cache.get(chain)
            if cached and cached[0] == current:
                return cached[1]
            data = render_svg(projection)
            self._svg_cache[chain] = (current, data)
            self._write_cache(chain, current, "svg", data)
            return data
        path = self.root / chain / "render" / f"rev-{revision:06d}.svg"
        if path.exists():
            return path.read_bytes()
        raise RevisionConflict(
            f"revision {revision} is not cached (current {current})", field="rev"
        )

    def export(self, chain: str, fmt: str) -> dict:
        projection = self.store.render_projection(chain)
        revision = projection["revision"]
        if fmt == "svg":
            data = render_svg(projection)
            suffix, body = "svg", data
        elif fmt in ("markdown", "md"):
            body = render_snapshot(projection, max_tokens=100_000).encode("utf-8")
            suffix = "md"
        else:
            raise OpError("format must be svg or markdown", field="format")
        path = self._write_cache(chain, revision, suffix, body)
        return {"path": str(path), "revision": revision}

    def _write_cache(self, chain: str, revision: int, suffix: str, body: bytes) -> Path:
        directory = self.root / chain / "render"
        directory.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass
        path = directory / f"rev-{revision:06d}.{suffix}"
        temporary = directory / f".rev-{revision:06d}.{suffix}.tmp"
        fd = os.open(temporary, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
        try:
            os.write(fd, body)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temporary, path)
        return path

    def chains(self) -> list[dict]:
        return self.store.list_chains()
