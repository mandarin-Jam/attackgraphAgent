from __future__ import annotations

import json

import pytest

from attackgraph.errors import ChainNotFound, OpError
from attackgraph.store import GraphStore

from .conftest import fixed_clock, open_chain


async def test_node_add_auto_ids_and_anchor_order(make_service):
    store, service = make_service()
    await open_chain(service)
    result = await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "info", "status": "success", "title": "first"},
        {"type": "info", "status": "success", "title": "after A1", "after": "A"},
        {"type": "info", "status": "success", "title": "after A2", "after": "A"},
    ])
    assert result["ids"] == ["A", "N1", "N2"]
    nodes = store.render_projection("c1")["nodes"]
    assert [n["title"] for n in nodes] == ["first", "after A1", "after A2"]


async def test_anchor_order_survives_replay(make_service, root):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "info", "status": "success", "title": "A"},
        {"type": "info", "status": "success", "title": "B", "after": "A"},
        {"type": "info", "status": "success", "title": "C", "after": "A"},
    ])
    before = store.render_projection("c1")
    reloaded = GraphStore(root, clock=fixed_clock)
    reloaded.load_all()
    assert reloaded.render_projection("c1") == before


async def test_update_and_archive(make_service):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "info", "status": "ready", "title": "probe"},
    ])
    result = await service.update("c1", "tester", "A", status="success", title="probe2",
                                  lines=["ok"])
    assert result["changed"] == ["A"]
    node = store.render_projection("c1")["nodes"][0]
    assert (node["status"], node["title"], node["lines"]) == ("success", "probe2", ["ok"])

    result = await service.archive("c1", "tester", "A", reason="noise")
    assert result["revision"] > 0
    assert store.render_projection("c1")["nodes"][0]["archived"] is True
    revision = store.render_projection("c1")["revision"]
    again = await service.archive("c1", "tester", "A")
    assert again["revision"] == revision


async def test_edges_are_idempotent_and_self_edges_rejected(make_service):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "info", "status": "success", "title": "A"},
        {"id": "B", "type": "action", "status": "success", "title": "B"},
    ], edges=[{"from": "A", "to": "B", "kind": "success"}])
    await service.add("c1", "tester", edges=[{"from": "A", "to": "B"}])
    assert len(store.render_projection("c1")["edges"]) == 1
    with pytest.raises(OpError):
        await service.add("c1", "tester", edges=[{"from": "A", "to": "A"}])


@pytest.mark.parametrize("node, field", [
    ({"type": "nope", "status": "success", "title": "x"}, "data.type"),
    ({"type": "info", "status": "nope", "title": "x"}, "data.status"),
    ({"type": "info", "status": "success", "title": ""}, "data.title"),
    ({"type": "info", "status": "success", "title": "x",
      "after": "missing"}, "data.after"),
    ({"type": "observation", "status": "success", "title": "x",
      "refs": ["other"]}, "data.refs"),
    ({"type": "communication", "status": "success", "title": "x",
      "refs": ["bad ref"]}, "data.refs"),
])
async def test_invalid_nodes(make_service, node, field):
    _store, service = make_service()
    await open_chain(service)
    with pytest.raises(OpError) as info:
        await service.add("c1", "tester", nodes=[node])
    assert info.value.field == field


async def test_duplicate_node_id(make_service):
    _store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "info", "status": "success", "title": "x"}])
    with pytest.raises(OpError) as info:
        await service.add("c1", "tester", nodes=[
            {"id": "A", "type": "info", "status": "success", "title": "y"}])
    assert info.value.field == "data.id"


async def test_atomic_batch_rejection_leaves_log_untouched(make_service, root):
    _store, service = make_service()
    await open_chain(service)
    log = root / "c1" / "events.jsonl"
    before = log.read_bytes()
    with pytest.raises(OpError):
        await service.add("c1", "tester", nodes=[
            {"type": "info", "status": "success", "title": "ok"},
            {"type": "info", "status": "bad", "title": "boom"},
        ])
    assert log.read_bytes() == before


async def test_idempotent_client_event_id(make_service):
    _store, service = make_service()
    await open_chain(service)
    first = await service.add("c1", "tester", client_event_id="abc", nodes=[
        {"type": "info", "status": "success", "title": "x"}])
    second = await service.add("c1", "tester", client_event_id="abc", nodes=[
        {"type": "info", "status": "success", "title": "dupe"}])
    assert second["duplicates"] == 1
    assert second["revision"] == first["revision"]
    assert len(_store.render_projection("c1")["nodes"]) == 1


async def test_corrupt_lines_and_torn_tail(make_service, root):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"type": "info", "status": "success", "title": "x"}])
    log = root / "c1" / "events.jsonl"
    with log.open("a", encoding="utf-8") as handle:
        handle.write("not json\n")
        handle.write(json.dumps({"v": 1, "seq": 999}) + "\n")
        handle.write('{"v":1,"seq":1000,"chain":"c1"')  # torn fragment
    reloaded = GraphStore(root, clock=fixed_clock)
    reloaded.load_all()
    assert reloaded.render_projection("c1")["revision"] == 2
    assert len(reloaded.render_projection("c1")["nodes"]) == 1
    assert len(reloaded.warnings) >= 2


async def test_legacy_node_types_are_canonicalized(make_service):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "info", "status": "success", "title": "a"},
        {"id": "B", "type": "lead", "status": "running", "title": "b"},
        {"id": "C", "type": "rootcause", "status": "success", "title": "c"},
        {"id": "D", "type": "comm", "status": "success", "title": "d"},
        {"id": "E", "type": "decision", "status": "success", "title": "e"},
    ])
    types = [n["type"] for n in store.render_projection("c1")["nodes"]]
    assert types == ["observation", "indicator", "vulnerability", "communication",
                     "observation"]


async def test_milestone_evidence_links_node_and_text(make_service):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "exploit", "status": "success", "title": "exploit"}])
    result = await service.milestone("c1", "tester", title="root", kind="root",
                                     value="uid=0", evidence="A")
    assert result["id"] == "MS1"
    projection = store.render_projection("c1")
    assert {"from": "A", "to": "MS1", "kind": "success", "label": "",
            "style": ""} in projection["edges"]
    await service.milestone("c1", "tester", title="quote", kind="quote",
                            value="ok", evidence="free text evidence")
    lines = store.render_projection("c1")["nodes"][-1]["lines"]
    assert lines == ["evidence: free text evidence"]


async def test_empty_or_corrupt_log_can_be_opened(make_service, root):
    (root / "c1").mkdir()
    (root / "c1" / "events.jsonl").write_text("garbage\n")
    _store, service = make_service()
    result = await open_chain(service)
    assert result["revision"] == 1
    await service.add("c1", "tester", nodes=[
        {"type": "info", "status": "success", "title": "x"}])
    assert len(_store.render_projection("c1")["nodes"]) == 1


async def test_summary_creates_report_and_frontier_edges(make_service):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "observation", "status": "success", "title": "a"},
        {"id": "B", "type": "exploit", "status": "success", "title": "b"},
        {"id": "C", "type": "observation", "status": "partial", "title": "c"},
    ], edges=[{"from": "A", "to": "B", "kind": "success"}])
    result = await service.summary("c1", "tester", title="任务完成",
                                   lines=["拿到会话", "可读历史"])
    assert result["summary_id"] == "SUM1"
    projection = store.render_projection("c1")
    summary = next(n for n in projection["nodes"] if n["id"] == "SUM1")
    assert summary["type"] == "report"
    assert summary["title"] == "任务完成"
    assert summary["lines"] == ["拿到会话", "可读历史"]
    edges = {(e["from"], e["to"]) for e in projection["edges"]}
    assert ("A", "B") in edges
    assert ("B", "SUM1") in edges      # frontier
    assert ("C", "SUM1") in edges      # frontier
    assert ("A", "SUM1") not in edges  # has an outgoing edge inside the task


async def test_summary_subset_and_idempotent_retry(make_service):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "observation", "status": "success", "title": "a"},
        {"id": "B", "type": "observation", "status": "success", "title": "b"},
    ])
    first = await service.summary("c1", "tester", title="part A", node_ids=["A"],
                                  client_event_id="sum-1")
    assert first["summary_id"] == "SUM1"
    retry = await service.summary("c1", "tester", title="part A", node_ids=["A"],
                                  client_event_id="sum-1")
    assert retry["duplicates"] == 1
    assert len([n for n in store.render_projection("c1")["nodes"]
                if n["type"] == "report"]) == 1
    second = await service.summary("c1", "tester", title="part B", node_ids=["B"])
    assert second["summary_id"] == "SUM2"
    edges = {(e["from"], e["to"]) for e in store.render_projection("c1")["edges"]}
    assert ("A", "SUM1") in edges
    assert ("B", "SUM2") in edges


async def test_second_summary_excludes_previous_reports(make_service):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "observation", "status": "success", "title": "a"},
        {"id": "B", "type": "exploit", "status": "success", "title": "b"},
    ], edges=[{"from": "A", "to": "B", "kind": "success"}])
    await service.summary("c1", "tester", title="first")
    await service.add("c1", "tester", nodes=[
        {"id": "C", "type": "observation", "status": "success", "title": "c"}])
    await service.summary("c1", "tester", title="second")
    edges = {(e["from"], e["to"]) for e in store.render_projection("c1")["edges"]}
    assert ("B", "SUM2") in edges
    assert ("C", "SUM2") in edges
    assert ("SUM1", "SUM2") not in edges


async def test_communication_refs_roundtrip(make_service):
    store, service = make_service()
    await open_chain(service)
    result = await service.add("c1", "tester", nodes=[
        {"id": "X", "type": "communication", "status": "success",
         "title": "使用了 agent B 的发现",
         "refs": ["task-b", "task-b/N3", "task-b"]},
        {"id": "Y", "type": "observation", "status": "success", "title": "y"},
    ])
    assert result["ids"] == ["X", "Y"]
    node = store.render_projection("c1")["nodes"][0]
    assert node["refs"] == ["task-b", "task-b/N3"]

    await service.update("c1", "tester", "Y", type="communication",
                         refs=["task-c/N9"])
    node = store.render_projection("c1")["nodes"][1]
    assert node["type"] == "communication"
    assert node["refs"] == ["task-c/N9"]

    with pytest.raises(OpError) as info:
        await service.update("c1", "tester", "Y", type="observation")
    assert info.value.field == "data.refs"


async def test_legacy_lane_events_are_skipped_on_replay(root):
    chain_dir = root / "old"
    chain_dir.mkdir()
    events = [
        {"v": 1, "seq": 1, "ts": "2026-01-01T00:00:00Z", "chain": "old",
         "agent": "a", "op": "chain.create", "client_event_id": None,
         "data": {"title": "Old", "lanes": ["recon"]}},
        {"v": 1, "seq": 2, "ts": "2026-01-01T00:00:00Z", "chain": "old",
         "agent": "a", "op": "node.add", "client_event_id": None,
         "data": {"id": "A", "lane": 0, "type": "info", "status": "success",
                  "title": "a"}},
        {"v": 1, "seq": 3, "ts": "2026-01-01T00:00:00Z", "chain": "old",
         "agent": "a", "op": "lane.pack", "client_event_id": None,
         "data": {"name": "recon", "node_ids": ["A"]}},
        {"v": 1, "seq": 4, "ts": "2026-01-01T00:00:00Z", "chain": "old",
         "agent": "a", "op": "node.add", "client_event_id": None,
         "data": {"id": "B", "lane": 0, "type": "info", "status": "success",
                  "title": "b"}},
    ]
    (chain_dir / "events.jsonl").write_text(
        "".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")
    store = GraphStore(root, clock=fixed_clock)
    store.load_all()
    projection = store.render_projection("old")
    assert [n["id"] for n in projection["nodes"]] == ["A", "B"]
    assert "lanes" not in projection
    assert any("lane.pack" in item["reason"] for item in store.warnings)


async def test_unknown_chain_raises(make_service):
    _store, service = make_service()
    with pytest.raises(ChainNotFound):
        await service.add("ghost", "tester", nodes=[
            {"type": "info", "status": "success", "title": "x"}])
