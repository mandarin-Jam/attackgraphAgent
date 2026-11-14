from __future__ import annotations

import asyncio

from attackgraph.store import GraphStore

from .conftest import fixed_clock, open_chain


async def test_concurrent_writes_are_serialized(make_service):
    store, service = make_service()
    await open_chain(service)

    async def writer(index: int):
        return await service.add("c1", f"agent-{index % 3}", nodes=[
            {"type": "action", "status": "success",
             "title": f"step {index}"}])

    results = await asyncio.gather(*(writer(i) for i in range(30)))
    revisions = sorted(result["revision"] for result in results)
    assert revisions == list(range(2, 32))

    projection = store.render_projection("c1")
    assert len(projection["nodes"]) == 30
    assert len({node["id"] for node in projection["nodes"]}) == 30
    assert projection["revision"] == 31

    log = store.root / "c1" / "events.jsonl"
    seqs = [line.split('"seq":', 1)[1].split(",", 1)[0]
            for line in log.read_text().splitlines()]
    assert seqs == [str(i) for i in range(1, 32)]


async def test_restart_rebuilds_identical_state(make_service, root):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "agent", client_event_id="fixed", nodes=[
        {"id": "A", "type": "info", "status": "success", "title": "A"},
        {"id": "B", "type": "exploit", "status": "fail", "title": "B"},
    ], edges=[{"from": "A", "to": "B", "kind": "fail"}])
    before = store.render_projection("c1")

    reloaded = GraphStore(root, clock=fixed_clock)
    reloaded.load_all()
    assert reloaded.render_projection("c1") == before

    duplicate = await reloaded.submit("c1", "agent", [
        {"op": "node.add", "data": {"type": "info", "status": "success",
                                    "title": "dupe"}}], "fixed")
    assert duplicate["duplicates"] == 1
    assert reloaded.render_projection("c1") == before


async def test_two_agents_keep_attribution(make_service):
    store, service = make_service()
    await open_chain(service)
    await asyncio.gather(
        service.add("c1", "claude-code", nodes=[
            {"type": "info", "status": "success", "title": "c"}]),
        service.add("c1", "strix/2", nodes=[
            {"type": "info", "status": "success", "title": "s"}]),
    )
    log = (store.root / "c1" / "events.jsonl").read_text().splitlines()
    agents = {line.split('"agent":"', 1)[1].split('"', 1)[0] for line in log[1:]}
    assert agents == {"claude-code", "strix/2"}
