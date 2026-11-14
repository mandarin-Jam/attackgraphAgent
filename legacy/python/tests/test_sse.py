from __future__ import annotations

import asyncio
import time

import httpx

from attackgraph.daemon import create_app
from attackgraph.store import SSEHub

from .conftest import FLAG_RULES, write_rules
from .helpers import running_server


async def _read_until(lines, predicate, timeout: float = 3.0) -> str:
    async def _read():
        async for line in lines:
            if predicate(line):
                return line
        raise AssertionError("stream ended before the expected line")

    return await asyncio.wait_for(_read(), timeout=timeout)


async def test_revision_pushed_within_one_second(root):
    write_rules(root, "c1", FLAG_RULES)
    app = create_app(root=root, heartbeat=30)
    async with running_server(app) as base:
        async with httpx.AsyncClient(base_url=base, timeout=10) as client:
            await client.post("/v1/chains/c1/open",
                              json={"title": "c1"})
            async with client.stream("GET", "/v1/chains/c1/stream") as response:
                assert response.status_code == 200
                assert response.headers["content-type"].startswith("text/event-stream")
                lines = response.aiter_lines()
                first = await _read_until(lines, lambda line: line.startswith("data:"))
                assert '"revision":1' in first

                started = time.monotonic()
                task = asyncio.create_task(client.post(
                    "/v1/chains/c1/events",
                    json={"ops": [{"op": "node.add", "data": {
                        "type": "info", "status": "success",
                        "title": "step"}}]},
                ))
                event = await _read_until(lines, lambda line: line.startswith("data:"),
                                          timeout=2.0)
                elapsed = time.monotonic() - started
                await task
                assert '"revision":2' in event
                assert elapsed < 1.0


async def test_heartbeat(root):
    write_rules(root, "c1", FLAG_RULES)
    app = create_app(root=root, heartbeat=0.2)
    async with running_server(app) as base:
        async with httpx.AsyncClient(base_url=base, timeout=10) as client:
            await client.post("/v1/chains/c1/open", json={"title": "c1"})
            async with client.stream("GET", "/v1/chains/c1/stream") as response:
                line = await _read_until(response.aiter_lines(),
                                         lambda item: item == ": heartbeat",
                                         timeout=3.0)
                assert line == ": heartbeat"


def test_slow_subscriber_is_dropped():
    hub = SSEHub(maxsize=2)
    token, queue = hub.subscribe("c1")
    hub.publish({"chain": "c1", "revision": 1})
    hub.publish({"chain": "c1", "revision": 2})
    hub.publish({"chain": "c1", "revision": 3})
    assert token not in hub._subs
    items = [queue.get_nowait(), queue.get_nowait()]
    assert items[-1] is None


async def test_reconnect_sees_full_state(root):
    write_rules(root, "c1", FLAG_RULES)
    app = create_app(root=root, heartbeat=0.2)
    async with running_server(app) as base:
        async with httpx.AsyncClient(base_url=base, timeout=10) as client:
            await client.post("/v1/chains/c1/open", json={"title": "c1"})
            await client.post("/v1/chains/c1/events", json={
                "ops": [{"op": "node.add", "data": {
                    "type": "info", "status": "success", "title": "x"}}]})
        async with httpx.AsyncClient(base_url=base, timeout=10) as client:
            snapshot = (await client.get("/v1/chains/c1/snapshot")).json()
            assert snapshot["revision"] == 2
            assert len(snapshot["nodes"]) == 1
