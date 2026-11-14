from __future__ import annotations

import hashlib
import xml.etree.ElementTree as ET

from attackgraph.render_md import render_snapshot
from attackgraph.render_svg import render_svg

from .conftest import FLAG_RULES, open_chain

GOLDEN = {
    "chain": "golden",
    "title": "Golden Chain",
    "agent": "tester",
    "revision": 7,
    "nodes": [
        {"id": "N1", "type": "info", "status": "success",
         "title": "GET /", "lines": ["LSSF portal"], "refs": [],
         "significance": None, "archived": False},
        {"id": "N2", "type": "exploit", "status": "fail",
         "title": "伪造 token", "lines": ["401 rejected"], "refs": [],
         "significance": None, "archived": False},
        {"id": "FLAG", "type": "milestone", "status": "success",
         "title": "FLAG: POCTF{abcd}", "lines": [], "refs": [],
         "significance": {"kind": "flag", "value": "POCTF{abcd}", "rule_id": "flag"},
         "archived": False},
    ],
    "edges": [
        {"from": "N1", "to": "N2", "kind": "success", "label": "pivot",
         "style": ""},
        {"from": "N2", "to": "FLAG", "kind": "success", "label": "", "style": "dashed"},
    ],
}


def test_svg_golden_hash():
    data = render_svg(GOLDEN)
    digest = hashlib.sha256(data).hexdigest()
    assert digest == "0710e3a67d51f8b495231d97c85aed31096f6ad7f140cd2683648577cc57670b"


def test_layout_follows_edges_and_has_no_lanes():
    from attackgraph.render_svg import _layout

    data = render_svg(GOLDEN)
    root = ET.fromstring(data)
    ns = {"s": "http://www.w3.org/2000/svg"}
    assert root.findall(".//s:g[@class='cluster']", ns) == []

    layout = _layout(GOLDEN)
    assert layout["ranks"] == {"N1": 0, "N2": 1, "FLAG": 2}
    assert layout["geo"]["N1"]["x"] < layout["geo"]["N2"]["x"] < layout["geo"]["FLAG"]["x"]
    assert "lanes" not in layout

    node_group = root.find(".//s:g[@id='node-N1']", ns)
    assert node_group is not None
    texts = {item.text for item in node_group.findall(".//s:text", ns)}
    assert {"OBSERVATION", "SUCCESS"} <= texts
    all_text = " ".join(item.text or "" for item in root.findall(".//s:text", ns))
    assert "一画布 = 一个任务" in all_text


def test_communication_refs_render_as_chip():
    projection = {
        "chain": "c", "title": "C", "agent": "a", "revision": 3,
        "nodes": [
            {"id": "C1", "type": "communication", "status": "success",
             "title": "借用 agent B 的发现", "lines": [], "refs": ["task-b/N3"],
             "significance": None, "archived": False},
        ],
        "edges": [],
    }
    data = render_svg(projection)
    text = data.decode()
    assert "↗ task-b/N3" in text
    markdown = render_snapshot(projection, max_tokens=10_000)
    assert "refs: task-b/N3" in markdown


def test_svg_is_byte_identical_and_valid():
    first = render_svg(GOLDEN)
    second = render_svg(GOLDEN)
    assert first == second
    root = ET.fromstring(first)
    assert root.tag.endswith("svg")
    assert b"Golden Chain" in first


async def test_render_survives_reload(make_service, root):
    from attackgraph.store import GraphStore

    store, service = make_service(rules=FLAG_RULES)
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"type": "info", "status": "success", "title": "recon",
         "lines": ["POCTF{abcd}"]},
        {"type": "exploit", "status": "fail", "title": "try"},
        {"type": "exploit", "status": "success", "title": "win"},
    ])
    before = render_svg(store.render_projection("c1"))
    reloaded = GraphStore(root)
    reloaded.load_all()
    assert render_svg(reloaded.render_projection("c1")) == before


async def test_archived_nodes_are_not_rendered(make_service):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "KEEP", "type": "info", "status": "success",
         "title": "visible-node"},
        {"id": "GONE", "type": "info", "status": "fail",
         "title": "archived-node"},
    ])
    await service.archive("c1", "tester", "GONE")
    svg = render_svg(store.render_projection("c1"))
    assert b"visible-node" in svg
    assert b"archived-node" not in svg
    assert b"archived 1" in svg


def test_edge_routes_forward_same_rank_and_back_edges():
    from attackgraph.render_svg import _edge_routes, _layout, _place_label

    projection = {
        "chain": "c", "title": "C", "agent": "a", "revision": 1,
        "nodes": [
            {"id": "n1", "type": "info", "status": "success",
             "title": "one", "lines": [], "refs": [], "significance": None,
             "archived": False},
            {"id": "n2", "type": "action", "status": "success",
             "title": "two", "lines": [], "refs": [], "significance": None,
             "archived": False},
            {"id": "n3", "type": "lead", "status": "running",
             "title": "three", "lines": [], "refs": [], "significance": None,
             "archived": False},
            {"id": "n4", "type": "exploit", "status": "success",
             "title": "four", "lines": [], "refs": [], "significance": None,
             "archived": False},
        ],
        "edges": [
            {"from": "n1", "to": "n2", "kind": "success", "label": "login", "style": ""},
            {"from": "n1", "to": "n3", "kind": "success", "label": "scan", "style": ""},
            {"from": "n2", "to": "n4", "kind": "success", "label": "RS256→HS256",
             "style": ""},
            {"from": "n3", "to": "n4", "kind": "success", "label": "pivot", "style": ""},
            {"from": "n4", "to": "n1", "kind": "fail", "label": "retry", "style": ""},
        ],
    }
    layout = _layout(projection)
    assert layout["ranks"] == {"n1": 0, "n2": 1, "n3": 1, "n4": 2}
    routes = _edge_routes(projection["edges"], layout)
    assert len(routes) == 5

    by_label = {edge["label"]: path for edge, path, _anchor in routes}
    assert " C " in by_label["login"]                     # forward S-curve
    assert by_label["retry"].count("L") == 3              # back-edge corridor
    assert layout["back_corridor"] > max(
        g["y"] + g["h"] for g in layout["geo"].values()
    ) - 1

    # Same-rank edges (possible when a cycle is broken) bracket through the
    # gap on the right instead of crossing the nodes in the column.
    same_edge = {"from": "s1", "to": "s2", "kind": "success"}
    manual = {
        "geo": {
            "s1": {"x": 40, "y": 100, "w": 280, "h": 80, "rank": 1},
            "s2": {"x": 40, "y": 240, "w": 280, "h": 80, "rank": 1},
        },
        "col_by_rank": {1: {"rank": 1, "x": 40, "w": 280}},
        "same_ord": {id(same_edge): 0},
        "back_ord": {},
        "back_corridor": 0,
    }
    same_route = _edge_routes([same_edge], manual)[0][1]
    assert same_route.count("L") == 3
    assert "346" in same_route  # 40 + 280 + 26 = right-side corridor

    obstacles = [(g["x"], g["y"], g["x"] + g["w"], g["y"] + g["h"])
                 for g in layout["geo"].values()]
    for _edge, _path, anchor in routes:
        rect = _place_label("label", anchor, obstacles)
        obstacles.append(rect)
    anchors = [anchor for _edge, _path, anchor in routes]
    assert len(set(anchors)) == len(anchors)

    data = render_svg(projection)
    for label in ("login", "scan", "RS256", "pivot", "retry"):
        assert data.count(label.encode()) == 1


def test_cycles_terminate_and_do_not_overlap():
    from attackgraph.render_svg import _layout

    projection = {
        "chain": "c", "title": "C", "agent": "a", "revision": 1,
        "nodes": [
            {"id": "a", "type": "action", "status": "success",
             "title": "a", "lines": [], "refs": [], "significance": None,
             "archived": False},
            {"id": "b", "type": "action", "status": "success",
             "title": "b", "lines": [], "refs": [], "significance": None,
             "archived": False},
            {"id": "c", "type": "action", "status": "success",
             "title": "c", "lines": [], "refs": [], "significance": None,
             "archived": False},
        ],
        "edges": [
            {"from": "a", "to": "b", "kind": "success", "label": "", "style": ""},
            {"from": "b", "to": "a", "kind": "fail", "label": "", "style": ""},
            {"from": "b", "to": "c", "kind": "success", "label": "", "style": ""},
        ],
    }
    layout = _layout(projection)
    assert len(layout["ranks"]) == 3
    rects = [(g["x"], g["y"], g["x"] + g["w"], g["y"] + g["h"])
             for g in layout["geo"].values()]
    for i, first in enumerate(rects):
        for second in rects[i + 1:]:
            assert not (first[0] < second[2] and second[0] < first[2]
                        and first[1] < second[3] and second[1] < first[3])
    assert render_svg(projection) == render_svg(projection)


def test_all_node_types_share_one_shape():
    from attackgraph.render_svg import _shape

    geo = {"x": 0, "y": 0, "w": 300, "h": 120}
    for node_type in ("observation", "indicator", "asset", "action", "exploit",
                      "vulnerability", "goal", "milestone", "report",
                      "communication"):
        node = {"type": node_type, "status": "success"}
        shape = _shape(node, geo)
        assert len(shape) == 2
        assert all(item.startswith("<rect") for item in shape)
        assert "<polygon" not in "".join(shape)


def test_svg_escapes_xml():
    projection = dict(GOLDEN)
    projection["nodes"] = [dict(GOLDEN["nodes"][0], title="<script> & 'quote' \"x\"",
                                lines=["a < b"])]
    projection["edges"] = []
    data = render_svg(projection)
    assert b"<script>" not in data
    assert b"&amp;" in data
    ET.fromstring(data)


def test_markdown_snapshot_and_truncation():
    text = render_snapshot(GOLDEN, max_tokens=10_000)
    assert "# Golden Chain — rev 7" in text
    assert "FLAG" in text
    assert "significance: flag=POCTF{abcd}" in text
    assert "`N1` -> `N2`" in text
    assert "## lanes" not in text
    big = dict(GOLDEN)
    big["nodes"] = [*GOLDEN["nodes"],
                    dict(GOLDEN["nodes"][0], id="LONG", title="x" * 500)]
    truncated = render_snapshot(big, max_tokens=100)
    assert truncated.endswith("… (truncated)\n")
    assert len(truncated) < len(render_snapshot(big, max_tokens=10_000))


async def test_cjk_wrapping_is_deterministic(make_service):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"type": "action", "status": "running",
         "title": "很长的中文标题" * 12, "lines": ["第二行内容" * 20]},
    ])
    projection = store.render_projection("c1")
    assert render_svg(projection) == render_svg(projection)
