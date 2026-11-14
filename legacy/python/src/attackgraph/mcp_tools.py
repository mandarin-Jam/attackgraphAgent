"""The MCP tools, shared by the HTTP and stdio transports.

Handlers only adapt protocol to a `Backend`; all semantics live in
`GraphService` (in-process) or the daemon's REST surface (bridge).
"""

from __future__ import annotations

import json
from typing import Literal, Protocol

from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import BaseModel, ConfigDict, Field

from .errors import GraphError

NodeType = Literal["observation", "indicator", "asset", "action", "exploit",
                   "vulnerability", "goal", "milestone", "report",
                   "communication"]
NodeStatus = Literal["success", "fail", "partial", "running", "ready", "abandoned"]
EdgeKindStr = Literal["success", "fail", "partial", "running", "ready", "abandoned"]


class NodeInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: NodeType = Field(description="Node type: shape encoding.")
    status: NodeStatus = Field(description="Process status: color encoding.")
    title: str = Field(description="Short title shown in the node.")
    id: str | None = Field(default=None, description="Optional chain-unique id; auto N1..")
    lines: list[str] | None = Field(default=None, description="Detail lines.")
    refs: list[str] | None = Field(
        default=None,
        description="Cross-canvas references for a communication node: "
                    "'chain' or 'chain/node'. Only allowed when type='communication'.",
    )
    after: str | None = Field(default=None, description="Insert after this node id.")


class EdgeInput(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    from_: str = Field(alias="from", description="Source node id.")
    to: str = Field(description="Target node id.")
    kind: EdgeKindStr = Field(default="success", description="Edge color semantics.")
    label: str | None = Field(default=None, description="Short edge label.")
    style: Literal["", "dashed"] = Field(default="", description="Solid or dashed.")


class Backend(Protocol):
    async def open(self, chain: str, *, title: str | None = None,
                   agent: str | None = None) -> dict: ...

    async def summary(self, chain: str, agent: str | None, *, title: str,
                      lines: list[str] | None = None, status: str = "success",
                      node_ids: list[str] | None = None,
                      client_event_id: str | None = None) -> dict: ...

    async def status(self, chain: str) -> dict: ...

    async def add(self, chain: str, agent: str | None, *,
                  nodes: list[dict] | None = None,
                  edges: list[dict] | None = None,
                  client_event_id: str | None = None) -> dict: ...

    async def update(self, chain: str, agent: str | None, node_id: str, *,
                     status: str | None = None, type: str | None = None,
                     title: str | None = None, lines: list[str] | None = None,
                     refs: list[str] | None = None,
                     client_event_id: str | None = None) -> dict: ...

    async def archive(self, chain: str, agent: str | None, node_id: str,
                      reason: str | None = None,
                      client_event_id: str | None = None) -> dict: ...

    async def milestone(self, chain: str, agent: str | None, *, title: str,
                        kind: str, value: str, evidence: str | None = None,
                        client_event_id: str | None = None) -> dict: ...

    async def observe(self, chain: str, agent: str | None, *, kind: str,
                      summary: str,
                      client_event_id: str | None = None) -> dict: ...

    async def snapshot(self, chain: str, *, max_tokens: int = 2000,
                       fmt: str = "markdown") -> str | dict: ...

    async def export(self, chain: str, fmt: str = "svg") -> dict: ...

    async def chains(self) -> dict | list: ...


class LocalBackend:
    def __init__(self, service) -> None:
        self.service = service

    async def open(self, chain, *, title=None, agent=None):
        return await self.service.open(chain, title=title,
                                       agent=agent or "unknown")

    async def summary(self, chain, agent, *, title, lines=None,
                      status="success", node_ids=None, client_event_id=None):
        return await self.service.summary(
            chain, agent or "unknown", title=title, lines=lines, status=status,
            node_ids=node_ids, client_event_id=client_event_id)

    async def status(self, chain):
        return self.service.status(chain)

    async def add(self, chain, agent, *, nodes=None, edges=None, client_event_id=None):
        return await self.service.add(chain, agent or "unknown", nodes=nodes,
                                      edges=edges, client_event_id=client_event_id)

    async def update(self, chain, agent, node_id, *, status=None, type=None,
                     title=None, lines=None, refs=None, client_event_id=None):
        return await self.service.update(
            chain, agent or "unknown", node_id, status=status, type=type,
            title=title, lines=lines, refs=refs,
            client_event_id=client_event_id)

    async def archive(self, chain, agent, node_id, reason=None, client_event_id=None):
        return await self.service.archive(
            chain, agent or "unknown", node_id, reason=reason,
            client_event_id=client_event_id)

    async def milestone(self, chain, agent, *, title, kind, value, evidence=None,
                        client_event_id=None):
        return await self.service.milestone(
            chain, agent or "unknown", title=title, kind=kind, value=value,
            evidence=evidence, client_event_id=client_event_id)

    async def observe(self, chain, agent, *, kind, summary, client_event_id=None):
        return await self.service.observe(
            chain, agent or "unknown", kind=kind, summary=summary,
            client_event_id=client_event_id)

    async def snapshot(self, chain, *, max_tokens=2000, fmt="markdown"):
        return self.service.snapshot(chain, max_tokens=max_tokens, fmt=fmt)

    async def export(self, chain, fmt="svg"):
        return self.service.export(chain, fmt)

    async def chains(self):
        return {"chains": self.service.chains()}


async def _run(coro):
    try:
        return await coro
    except GraphError as exc:
        raise ToolError(str(exc)) from exc
    except ValueError as exc:
        raise ToolError(str(exc)) from exc


def _compact(result: dict) -> dict:
    """Keep tool responses small and stable."""
    keys = ("revision", "ids", "id", "changed", "duplicates", "milestones",
            "detections", "warnings", "rules_loaded", "path", "summary_id")
    return {k: result[k] for k in keys if k in result}


def build_mcp(backend: Backend, *, name: str = "attackgraph") -> MCPServer:
    mcp = MCPServer(
        name,
        instructions=(
            "Record attack reasoning as a graph. Each chain is one task canvas: "
            "open a separate chain for each task (one per user task in Claude; "
            "one per subagent task in Strix), and write node titles, detail "
            "lines, and summary text in the same language the user is speaking. "
            "Call graph_add after every state-changing action, including failed "
            "attempts, and add edges for real causal/time order. Call "
            "graph_status when you need context: running nodes, nodes without "
            "edges, existing summaries, cross-task refs, and hints. When another "
            "agent's finding matters, create a communication node in your own "
            "chain and put its chain (or chain/node) in refs. When this task's "
            "result is known, call graph_summary(title, lines) once: it creates "
            "a REPORT node and connects the task's frontier nodes. A node that "
            "is still in progress must use status='running' and be updated with "
            "graph_update as soon as it succeeds, fails, or is abandoned. Use "
            "graph_observe for low-level facts. Milestones are created "
            "automatically when the human-configured rules match. Derive nodes "
            "and summaries from actions that actually happened; do not copy "
            "example names, counts, or step sequences."
        ),
    )

    @mcp.tool()
    async def graph_open(chain: str, title: str | None = None,
                         agent: str | None = None) -> dict:
        """Open or create one task canvas. Use a distinct chain per task: a
        Claude agent may work on several tasks, and each Strix subagent owns its
        own task chain. Re-opening updates metadata only. Loads and validates
        human significance rules."""
        return _compact(await _run(backend.open(chain, title=title,
                                                agent=agent)))

    @mcp.tool()
    async def graph_summary(chain: str, title: str,
                            lines: list[str] | None = None,
                            status: NodeStatus = "success",
                            node_ids: list[str] | None = None,
                            client_event_id: str | None = None,
                            agent: str | None = None) -> dict:
        """Close this task canvas with one atomic call: create a REPORT summary
        node (`title`, `lines`) and connect the task's frontier nodes to it.
        `node_ids` defaults to every visible node in the chain. Use this when
        the task's result is known; do not wait until the whole engagement ends.
        If the task is still incomplete, use status='partial'."""
        return _compact(await _run(backend.summary(
            chain, agent, title=title, lines=lines, status=status,
            node_ids=node_ids, client_event_id=client_event_id)))

    @mcp.tool()
    async def graph_add(chain: str, nodes: list[NodeInput] | None = None,
                        edges: list[EdgeInput] | None = None,
                        client_event_id: str | None = None,
                        agent: str | None = None) -> dict:
        """Record one or more attack steps and their relationships. Call after
        every action that changes attack state, including failed attempts.
        For work that is still in progress use status='running' and update the
        same node with graph_update when it finishes. Returns the new revision,
        node ids, and any auto-detected milestones."""
        node_dicts = [n.model_dump(exclude_none=True) for n in nodes or []]
        edge_dicts = [e.model_dump(by_alias=True, exclude_none=True) for e in edges or []]
        result = await _run(backend.add(chain, agent, nodes=node_dicts,
                                        edges=edge_dicts,
                                        client_event_id=client_event_id))
        return _compact(result)

    @mcp.tool()
    async def graph_update(chain: str, id: str, status: NodeStatus | None = None,
                           type: NodeType | None = None, title: str | None = None,
                           lines: list[str] | None = None,
                           refs: list[str] | None = None,
                           client_event_id: str | None = None,
                           agent: str | None = None) -> dict:
        """Update an existing node in place (status, type, title, lines, refs).
        Use this promptly when a running node succeeds, fails, or is abandoned;
        do not leave stale 'running' nodes in the graph."""
        result = await _run(backend.update(
            chain, agent, id, status=status, type=type, title=title, lines=lines,
            refs=refs, client_event_id=client_event_id))
        return _compact(result)

    @mcp.tool()
    async def graph_archive(chain: str, id: str, reason: str | None = None,
                            client_event_id: str | None = None,
                            agent: str | None = None) -> dict:
        """Logically archive a node. History is kept; rendering and progress
        skip it. Archiving an already archived node is a no-op."""
        return _compact(await _run(backend.archive(chain, agent, id, reason=reason,
                                                   client_event_id=client_event_id)))

    @mcp.tool()
    async def graph_milestone(chain: str, title: str, kind: str, value: str,
                              evidence: str | None = None,
                              client_event_id: str | None = None,
                              agent: str | None = None) -> dict:
        """Record an explicit key outcome (flag, credential, root shell, ...).
        Rules are not scanned for explicit milestones."""
        return _compact(await _run(backend.milestone(
            chain, agent, title=title, kind=kind, value=value, evidence=evidence,
            client_event_id=client_event_id)))

    @mcp.tool()
    async def graph_observe(chain: str, kind: str, summary: str,
                            client_event_id: str | None = None,
                            agent: str | None = None) -> dict:
        """Record a low-level observation (tool output, request result). It is
        not rendered, but human rules are matched against its summary."""
        return _compact(await _run(backend.observe(
            chain, agent, kind=kind, summary=summary,
            client_event_id=client_event_id)))

    @mcp.tool()
    async def graph_status(chain: str) -> dict:
        """Read your working context before deciding what to do next: running
        nodes, nodes without any edge, existing REPORT summaries, cross-task
        refs, counts, recent nodes, and deterministic hints. Call it before
        graph_summary and after a few actions."""
        return await _run(backend.status(chain))

    @mcp.tool()
    async def graph_snapshot(chain: str, max_tokens: int = 2000,
                             format: Literal["markdown", "json"] = "markdown"):
        """Read the current graph as a compact Markdown (or JSON) snapshot.
        Use this to recall state; SVG is never inlined."""
        result = await _run(backend.snapshot(chain, max_tokens=max_tokens,
                                             fmt=format))
        return result if isinstance(result, str) else json.dumps(result,
                                                                ensure_ascii=False)

    @mcp.tool()
    async def graph_export(chain: str,
                           format: Literal["svg", "markdown"] = "svg") -> dict:
        """Write a deterministic SVG or Markdown file under the data root and
        return its path and revision (never the file contents)."""
        return _compact(await _run(backend.export(chain, format)))

    @mcp.tool()
    async def graph_chains() -> dict:
        """List task canvases with title, agent, revision, node/edge counts,
        and summary counts. One chain is one task canvas."""
        return await _run(backend.chains())

    return mcp


__all__ = ["EdgeInput", "NodeInput", "Backend", "LocalBackend", "build_mcp"]
