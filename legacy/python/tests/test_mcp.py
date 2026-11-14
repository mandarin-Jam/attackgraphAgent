from __future__ import annotations

import asyncio
import json
import os
import sys

import httpx
import httpx2
import pytest
from mcp import Client, StdioServerParameters
from mcp.client.streamable_http import streamable_http_client

from attackgraph.daemon import create_app
from attackgraph.mcp_tools import LocalBackend, build_mcp

from .conftest import FLAG_RULES
from .helpers import running_server

EXPECTED_TOOLS = {
    "graph_open", "graph_summary", "graph_add", "graph_update", "graph_archive",
    "graph_milestone", "graph_observe", "graph_status", "graph_snapshot",
    "graph_export", "graph_chains",
}


def _text(result) -> str:
    return result.content[0].text if result.content else ""


async def test_in_memory_tools(make_service):
    store, service = make_service(rules=FLAG_RULES)
    mcp = build_mcp(LocalBackend(service))
    async with Client(mcp) as client:
        tools = await client.list_tools()
        assert {tool.name for tool in tools.tools} == EXPECTED_TOOLS
        open_schema = next(tool for tool in tools.tools
                           if tool.name == "graph_open").input_schema
        assert "lanes" not in open_schema.get("properties", {})

        opened = await client.call_tool("graph_open", {
            "chain": "c1", "title": "Chain"})
        assert not opened.is_error
        assert '"rules_loaded"' in _text(opened)

        added = await client.call_tool("graph_add", {
            "chain": "c1", "agent": "mcp-test",
            "nodes": [{"type": "observation", "status": "success",
                       "title": "portal", "lines": ["POCTF{abcd}"]}],
            "edges": []})
        assert not added.is_error
        assert "FLAG" in _text(added)

        summary = await client.call_tool("graph_summary", {
            "chain": "c1", "title": "任务结果"})
        assert not summary.is_error
        assert "SUM1" in _text(summary)

        snapshot = await client.call_tool("graph_snapshot", {"chain": "c1"})
        assert "POCTF{abcd}" in _text(snapshot)

        status = await client.call_tool("graph_status", {"chain": "c1"})
        assert not status.is_error

        chains = await client.call_tool("graph_chains", {})
        assert "c1" in _text(chains)

        exported = await client.call_tool("graph_export", {"chain": "c1",
                                                           "format": "markdown"})
        assert ".md" in _text(exported)
    assert store.render_projection("c1")["nodes"][0]["id"] == "N1"


async def test_summary_status_and_refs_via_mcp(make_service):
    store, service = make_service()
    mcp = build_mcp(LocalBackend(service))
    async with Client(mcp) as client:
        await client.call_tool("graph_open", {"chain": "c1"})
        added = await client.call_tool("graph_add", {
            "chain": "c1",
            "nodes": [
                {"id": "N1", "type": "observation", "status": "success",
                 "title": "枚举接口"},
                {"id": "N2", "type": "exploit", "status": "success",
                 "title": "拿到 MEDIUM 会话"},
                {"id": "N3", "type": "communication", "status": "success",
                 "title": "使用 agent B 的发现", "refs": ["task-b/N3"]},
                {"id": "N4", "type": "action", "status": "running",
                 "title": "读取历史记录"},
            ],
            "edges": [{"from": "N1", "to": "N2"}]})
        assert not added.is_error
        added_text = _text(added)
        assert "running" in added_text

        status = await client.call_tool("graph_status", {"chain": "c1"})
        assert not status.is_error
        context = json.loads(_text(status))
        assert context["running"] == ["N4"]
        assert context["isolated"] == ["N3", "N4"]
        assert context["refs"] == [{"id": "N3",
                                    "title": "使用 agent B 的发现",
                                    "refs": ["task-b/N3"]}]
        assert any("running" in hint for hint in context["hints"])

        staged = await client.call_tool("graph_summary", {
            "chain": "c1",
            "title": "已获得 MEDIUM 会话",
            "lines": ["伪造的 JWT 被接受", "可读取历史记录"],
            "client_event_id": "sum-1"})
        assert not staged.is_error
        result = json.loads(_text(staged))
        assert result["summary_id"] == "SUM1"

        retry = await client.call_tool("graph_summary", {
            "chain": "c1", "title": "已获得 MEDIUM 会话",
            "client_event_id": "sum-1"})
        assert not retry.is_error
        assert json.loads(_text(retry))["duplicates"] == 1

        after = json.loads(_text(await client.call_tool(
            "graph_status", {"chain": "c1"})))
        assert after["summaries"] == ["SUM1"]
        assert after["counts"]["nodes"] == 5

    projection = store.render_projection("c1")
    summary = next(n for n in projection["nodes"] if n["id"] == "SUM1")
    assert summary["type"] == "report"
    assert summary["status"] == "success"
    assert summary["title"] == "已获得 MEDIUM 会话"
    assert summary["lines"] == ["伪造的 JWT 被接受", "可读取历史记录"]
    edges = {(e["from"], e["to"]) for e in projection["edges"]}
    assert ("N1", "N2") in edges
    assert ("N2", "SUM1") in edges
    assert ("N3", "SUM1") in edges
    assert ("N4", "SUM1") in edges
    assert len(projection["nodes"]) == 5


async def test_separate_task_canvases(make_service):
    store, service = make_service()
    mcp = build_mcp(LocalBackend(service))
    async with Client(mcp) as client:
        for chain in ("task-a", "task-b"):
            await client.call_tool("graph_open", {"chain": chain, "title": chain})
            await client.call_tool("graph_add", {
                "chain": chain,
                "nodes": [{"id": "A", "type": "observation", "status": "success",
                           "title": chain}]})
        chains = json.loads(_text(await client.call_tool("graph_chains", {})))
    assert [item["chain"] for item in chains["chains"]] == ["task-a", "task-b"]
    assert all("nodes" in item and "summaries" in item
               for item in chains["chains"])
    assert len(store.render_projection("task-a")["nodes"]) == 1
    assert len(store.render_projection("task-b")["nodes"]) == 1
    assert "lanes" not in store.render_projection("task-a")


async def test_tool_errors_are_model_visible(make_service):
    _store, service = make_service()
    mcp = build_mcp(LocalBackend(service))
    async with Client(mcp) as client:
        result = await client.call_tool("graph_add", {
            "chain": "ghost",
            "nodes": [{"type": "observation", "status": "success",
                       "title": "x"}]})
        assert result.is_error
        assert "chain not found" in _text(result)


async def test_open_reports_rule_field_error(make_service):
    _store, service = make_service()
    from .conftest import write_rules

    write_rules(service.store.root, "bad", "version: 1\nrules:\n"
                "  - {id: x, match: '(', kind: k}\n")
    mcp = build_mcp(LocalBackend(service))
    async with Client(mcp) as client:
        result = await client.call_tool("graph_open", {"chain": "bad"})
        assert result.is_error
        assert "rules[0].match" in _text(result)


async def test_http_mcp(root):
    app = create_app(root=root)
    async with running_server(app) as base:
        async with Client(f"{base}/mcp") as client:
            tools = await client.list_tools()
            assert {tool.name for tool in tools.tools} == EXPECTED_TOOLS
            opened = await client.call_tool("graph_open", {
                "chain": "http1", "agent": "strix/1"})
            assert not opened.is_error
            added = await client.call_tool("graph_add", {
                "chain": "http1", "agent": "strix/1",
                "nodes": [{"type": "action", "status": "fail",
                           "title": "denied"}]})
            assert not added.is_error
        projection = app.state.store.render_projection("http1")
        assert projection["nodes"][0]["status"] == "fail"
        assert app.state.store.list_chains()[0]["agent"] == "strix/1"


async def test_http_mcp_requires_bearer(root):
    app = create_app(root=root, token="sekret")
    async with running_server(app) as base:
        async with httpx.AsyncClient(base_url=base, timeout=10) as client:
            denied = await client.post("/mcp", json={})
            assert denied.status_code == 401
            allowed = await client.post(
                "/mcp", json={},
                headers={"Authorization": "Bearer sekret",
                         "Accept": "application/json, text/event-stream"})
            assert allowed.status_code != 401

        http = httpx2.AsyncClient(headers={"Authorization": "Bearer sekret"})
        try:
            transport = streamable_http_client(f"{base}/mcp", http_client=http)
            async with Client(transport) as client:
                result = await client.call_tool("graph_open", {
                    "chain": "token-chain"})
                assert not result.is_error
        finally:
            await http.aclose()


async def test_stdio_bridge(root):
    app = create_app(root=root)
    async with running_server(app) as base:
        env = dict(os.environ)
        env.update({"AGG_URL": base, "AGG_AGENT": "bridge-agent"})
        params = StdioServerParameters(
            command=sys.executable, args=["-m", "attackgraph.bridge"], env=env)
        async with Client(params) as client:
            tools = await client.list_tools()
            assert {tool.name for tool in tools.tools} == EXPECTED_TOOLS
            opened = await client.call_tool("graph_open", {"chain": "bridge1"})
            assert not opened.is_error
            added = await client.call_tool("graph_add", {
                "chain": "bridge1",
                "nodes": [{"type": "observation", "status": "success",
                           "title": "via stdio"}]})
            assert not added.is_error
            await client.call_tool("graph_open", {"chain": "bridge2"})
            await client.call_tool("graph_add", {
                "chain": "bridge2",
                "nodes": [{"id": "B1", "type": "observation", "status": "success",
                           "title": "探索"}]})
            summary = await client.call_tool("graph_summary", {
                "chain": "bridge2", "title": "桥接任务已完成"})
            assert not summary.is_error
            assert "SUM1" in _text(summary)
            status = await client.call_tool("graph_status", {"chain": "bridge2"})
            assert not status.is_error
            assert json.loads(_text(status))["summaries"] == ["SUM1"]
        projection = app.state.store.render_projection("bridge1")
        assert projection["nodes"][0]["title"] == "via stdio"
        summary_projection = app.state.store.render_projection("bridge2")
        assert len(summary_projection["nodes"]) == 2


async def test_http_and_stdio_agents_share_one_chain(root):
    app = create_app(root=root)
    async with running_server(app) as base:
        env = dict(os.environ)
        env.update({"AGG_URL": base, "AGG_AGENT": "bridge-agent"})
        params = StdioServerParameters(
            command=sys.executable, args=["-m", "attackgraph.bridge"], env=env)
        async with Client(f"{base}/mcp") as http_client, Client(params) as stdio:
            await http_client.call_tool("graph_open", {
                "chain": "shared", "agent": "strix"})
            calls = []
            for index in range(8):
                calls.append(http_client.call_tool("graph_add", {
                    "chain": "shared", "agent": f"strix/{index}",
                    "nodes": [{"type": "action", "status": "success",
                               "title": f"http {index}"}]}))
                calls.append(stdio.call_tool("graph_add", {
                    "chain": "shared",
                    "nodes": [{"type": "observation", "status": "fail",
                               "title": f"stdio {index}"}]}))
            results = await asyncio.gather(*calls)
            assert all(not result.is_error for result in results)
    projection = app.state.store.render_projection("shared")
    assert projection["revision"] == 17
    assert len(projection["nodes"]) == 16
    log = (root / "shared" / "events.jsonl").read_text().splitlines()
    seqs = [json.loads(line)["seq"] for line in log]
    assert seqs == list(range(1, 18))
    agents = {json.loads(line)["agent"] for line in log[1:]}
    assert "strix/0" in agents and "bridge-agent" in agents


@pytest.mark.parametrize("format", ["svg", "markdown"])
async def test_export_formats(make_service, format):
    _store, service = make_service()
    mcp = build_mcp(LocalBackend(service))
    async with Client(mcp) as client:
        await client.call_tool("graph_open", {"chain": "c1"})
        await client.call_tool("graph_add", {
            "chain": "c1",
            "nodes": [{"type": "observation", "status": "success", "title": "x"}]})
        result = await client.call_tool("graph_export", {"chain": "c1",
                                                         "format": format})
        assert not result.is_error
        suffix = ".svg" if format == "svg" else ".md"
        assert suffix in _text(result)
