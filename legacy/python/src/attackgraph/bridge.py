"""agmcp: stdio MCP bridge to the daemon (DESIGN §11.2).

Exposes the same tools over stdio and forwards each call to the daemon's
internal HTTP surface.  It holds no state and never writes the log itself.
"""

from __future__ import annotations

import os
from urllib.parse import quote

import httpx

from .errors import GraphError
from .mcp_tools import build_mcp

DEFAULT_URL = "http://127.0.0.1:8787"


class HttpBackend:
    def __init__(self, base_url: str, *, token: str | None = None,
                 agent: str = "unknown") -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.agent = agent
        self._client: httpx.AsyncClient | None = None

    def _headers(self, agent: str | None) -> dict[str, str]:
        headers = {"X-AGG-Agent": agent or self.agent}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        return headers

    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(base_url=self.base_url, timeout=30.0)
        return self._client

    def _path(self, chain: str, suffix: str = "") -> str:
        return f"/v1/chains/{quote(chain, safe='')}{suffix}"

    async def _request(self, method: str, path: str, *, agent: str | None,
                       json: dict | None = None, params: dict | None = None):
        response = await self.client().request(
            method, path, headers=self._headers(agent), json=json, params=params
        )
        if response.status_code >= 400:
            try:
                error = response.json().get("error", {})
            except Exception:
                error = {}
            message = error.get("message") or response.text or response.reason_phrase
            raise GraphError(message, field=error.get("field"))
        return response

    async def open(self, chain, *, title=None, agent=None):
        response = await self._request(
            "POST", self._path(chain, "/open"), agent=agent,
            json={"title": title, "agent": agent or self.agent},
        )
        return response.json()

    async def summary(self, chain, agent, *, title, lines=None,
                      status="success", node_ids=None, client_event_id=None):
        body = {"agent": agent or self.agent, "client_event_id": client_event_id,
                "title": title, "status": status}
        if lines is not None:
            body["lines"] = lines
        if node_ids is not None:
            body["node_ids"] = node_ids
        response = await self._request(
            "POST", self._path(chain, "/summary"), agent=agent, json=body,
        )
        return response.json()

    async def status(self, chain):
        response = await self._request("GET", self._path(chain, "/status"),
                                       agent=None)
        return response.json()

    async def add(self, chain, agent, *, nodes=None, edges=None, client_event_id=None):
        ops = [{"op": "node.add", "data": node} for node in nodes or []]
        ops += [{"op": "edge.add", "data": edge} for edge in edges or []]
        response = await self._request(
            "POST", self._path(chain, "/events"), agent=agent,
            json={"agent": agent or self.agent, "client_event_id": client_event_id,
                  "ops": ops},
        )
        return response.json()

    async def update(self, chain, agent, node_id, *, status=None, type=None,
                     title=None, lines=None, refs=None, client_event_id=None):
        data = {"id": node_id}
        for key, value in (("status", status), ("type", type), ("title", title),
                           ("lines", lines), ("refs", refs)):
            if value is not None:
                data[key] = value
        response = await self._request(
            "POST", self._path(chain, "/events"), agent=agent,
            json={"agent": agent or self.agent, "client_event_id": client_event_id,
                  "ops": [{"op": "node.update", "data": data}]},
        )
        return response.json()

    async def archive(self, chain, agent, node_id, reason=None, client_event_id=None):
        data = {"id": node_id}
        if reason:
            data["reason"] = reason
        response = await self._request(
            "POST", self._path(chain, "/events"), agent=agent,
            json={"agent": agent or self.agent, "client_event_id": client_event_id,
                  "ops": [{"op": "node.archive", "data": data}]},
        )
        return response.json()

    async def milestone(self, chain, agent, *, title, kind, value, evidence=None,
                        client_event_id=None):
        data = {"title": title, "significance": {"kind": kind, "value": value}}
        if evidence is not None:
            data["evidence"] = evidence
        response = await self._request(
            "POST", self._path(chain, "/events"), agent=agent,
            json={"agent": agent or self.agent, "client_event_id": client_event_id,
                  "ops": [{"op": "milestone.add", "data": data}]},
        )
        result = response.json()
        if result.get("milestones"):
            result["id"] = result["milestones"][0]["id"]
        return result

    async def observe(self, chain, agent, *, kind, summary, client_event_id=None):
        response = await self._request(
            "POST", self._path(chain, "/events"), agent=agent,
            json={"agent": agent or self.agent, "client_event_id": client_event_id,
                  "ops": [{"op": "observe",
                           "data": {"kind": kind, "summary": summary}}]},
        )
        result = response.json()
        result["detections"] = result.get("milestones", [])
        return result

    async def snapshot(self, chain, *, max_tokens=2000, fmt="markdown"):
        fmt = "markdown" if fmt in ("markdown", "md") else "json"
        response = await self._request(
            "GET", self._path(chain, "/snapshot"), agent=None,
            params={"format": fmt, "max_tokens": max_tokens},
        )
        if fmt == "json":
            return response.json()
        return response.text

    async def export(self, chain, fmt="svg"):
        response = await self._request(
            "POST", self._path(chain, "/export"), agent=None,
            json={"format": fmt},
        )
        return response.json()

    async def chains(self):
        response = await self._request("GET", "/v1/chains", agent=None)
        return response.json()


def main() -> None:
    backend = HttpBackend(
        os.environ.get("AGG_URL", DEFAULT_URL),
        token=os.environ.get("AGG_TOKEN") or None,
        agent=os.environ.get("AGG_AGENT", "unknown"),
    )
    mcp = build_mcp(backend, name="attackgraph-bridge")
    mcp.run(transport="stdio")


if __name__ == "__main__":  # pragma: no cover
    main()
