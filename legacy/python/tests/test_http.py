from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from attackgraph.daemon import create_app

from .conftest import FLAG_RULES, write_rules


@pytest.fixture
def client(root):
    write_rules(root, "c1", FLAG_RULES)
    app = create_app(root=root)
    with TestClient(app) as test_client:
        yield test_client


def open_c1(client: TestClient):
    return client.post("/v1/chains/c1/open", json={"title": "Chain"})


def add_flag(client: TestClient):
    return client.post("/v1/chains/c1/events", json={
        "agent": "tester",
        "client_event_id": "evt-1",
        "ops": [{"op": "node.add", "data": {
            "id": "V1", "type": "info", "status": "success",
            "title": "portal", "lines": ["POCTF{abcd}"],
        }}],
    })


def test_health_and_open(client):
    assert client.get("/healthz").json() == {"ok": True}
    response = open_c1(client)
    assert response.status_code == 200
    body = response.json()
    assert body == {"revision": 1, "rules_loaded": ["flag"]}


def test_event_flow_snapshot_svg_and_export(client):
    open_c1(client)
    response = add_flag(client)
    assert response.status_code == 200
    body = response.json()
    assert body["milestones"][0]["id"] == "FLAG"
    assert body["revision"] == 4

    snapshot = client.get("/v1/chains/c1/snapshot").json()
    assert [n["id"] for n in snapshot["nodes"]] == ["V1", "FLAG"]
    assert "lanes" not in snapshot

    markdown = client.get("/v1/chains/c1/snapshot?format=markdown")
    assert markdown.status_code == 200
    assert "FLAG: POCTF{abcd}" in markdown.text

    svg = client.get("/v1/chains/c1/svg")
    assert svg.status_code == 200
    assert svg.headers["content-type"].startswith("image/svg+xml")
    assert svg.headers["etag"] == '"rev-4"'

    exported = client.post("/v1/chains/c1/export", json={"format": "svg"}).json()
    assert exported["revision"] == 4
    data = Path(exported["path"]).read_bytes()
    assert hashlib.sha256(data).hexdigest() == hashlib.sha256(svg.content).hexdigest()
    again = client.post("/v1/chains/c1/export", json={"format": "svg"}).json()
    assert Path(again["path"]).read_bytes() == data


def test_old_uncached_revision_is_409(client):
    open_c1(client)
    add_flag(client)
    response = client.get("/v1/chains/c1/svg?rev=1")
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "revision_not_cached"


def test_chains_are_independent_canvases(client):
    for chain in ("task-a", "task-b"):
        response = client.post(f"/v1/chains/{chain}/open", json={"title": chain})
        assert response.status_code == 200
        assert "lanes" not in response.json()
        client.post(f"/v1/chains/{chain}/events", json={"ops": [
            {"op": "node.add", "data": {"id": "A", "type": "observation",
                                        "status": "success", "title": chain}}]})

    listing = client.get("/v1/chains").json()["chains"]
    by_chain = {item["chain"]: item for item in listing}
    assert by_chain["task-a"]["nodes"] == 1
    assert by_chain["task-b"]["nodes"] == 1
    assert all("lanes" not in item for item in listing)

    snapshot = client.get("/v1/chains/task-a/snapshot").json()
    assert [n["title"] for n in snapshot["nodes"]] == ["task-a"]


def test_summary_and_status_endpoints(client):
    client.post("/v1/chains/staged/open", json={"title": "x"})
    client.post("/v1/chains/staged/events", json={"ops": [
        {"op": "node.add", "data": {"id": "A", "type": "observation",
                                    "status": "success", "title": "probe"}},
        {"op": "node.add", "data": {"id": "B", "type": "exploit",
                                    "status": "success", "title": "foothold"}},
        {"op": "node.add", "data": {"id": "C", "type": "action",
                                    "status": "running", "title": "shell"}},
        {"op": "edge.add", "data": {"from": "A", "to": "B",
                                    "kind": "success"}},
        {"op": "edge.add", "data": {"from": "B", "to": "C",
                                    "kind": "success"}},
    ]})
    status = client.get("/v1/chains/staged/status").json()
    assert status["running"] == ["C"]
    assert status["isolated"] == []
    assert status["counts"]["nodes"] == 3
    assert any("running" in hint for hint in status["hints"])

    summary = client.post("/v1/chains/staged/summary", json={
        "title": "获得立足点", "lines": ["webshell 可执行"],
    })
    assert summary.status_code == 200
    body = summary.json()
    assert body["summary_id"] == "SUM1"
    snapshot = client.get("/v1/chains/staged/snapshot").json()
    summary_node = next(n for n in snapshot["nodes"] if n["id"] == "SUM1")
    assert summary_node["type"] == "report"
    assert summary_node["title"] == "获得立足点"
    edges = {(e["from"], e["to"]) for e in snapshot["edges"]}
    assert ("C", "SUM1") in edges
    assert ("A", "SUM1") not in edges


def test_unknown_chain_is_404(client):
    response = client.get("/v1/chains/ghost/snapshot")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "chain_not_found"


def test_invalid_chain_name_is_rejected(client):
    response = client.post("/v1/chains/bad%20name/open", json={})
    assert response.status_code in (400, 404)


def test_invalid_op_is_400(client):
    open_c1(client)
    response = client.post("/v1/chains/c1/events",
                           json={"ops": [{"op": "nope", "data": {}}]})
    assert response.status_code == 400
    assert response.json()["error"]["field"] == "op"


def test_viewer_is_served(client):
    response = client.get("/")
    assert response.status_code == 200
    assert "text/html" in response.headers["content-type"]
    assert "Content-Security-Policy" in response.headers
    assert "AttackGraph" in response.text


def test_non_loopback_requires_token(root):
    with pytest.raises(ValueError, match="bearer token"):
        create_app(root=root, host="0.0.0.0")
    app = create_app(root=root, host="0.0.0.0", token="sekret")
    assert app is not None


def test_bearer_auth(root):
    write_rules(root, "c1", FLAG_RULES)
    app = create_app(root=root, token="sekret")
    with TestClient(app) as client:
        assert client.get("/healthz").status_code == 200
        assert client.get("/v1/chains").status_code == 401
        assert client.get("/v1/chains").headers["www-authenticate"] == "Bearer"
        ok = client.get("/v1/chains", headers={"Authorization": "Bearer sekret"})
        assert ok.status_code == 200
        assert client.get("/", headers={"Authorization": "Bearer wrong"}).status_code == 401
