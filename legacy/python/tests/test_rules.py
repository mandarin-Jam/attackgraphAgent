from __future__ import annotations

import pytest

from attackgraph.errors import RuleConfigError
from attackgraph.rules import evaluate, parse_rules

from .conftest import FIXED_TS, FLAG_RULES, open_chain, write_rules


def _rule(**overrides) -> str:
    fields = {"id": "r1", "match": "abc", "kind": "k1"}
    fields.update(overrides)
    body = "\n".join(f"    {key}: {value}" for key, value in fields.items())
    return f"version: 1\nrules:\n  - \n{body}\n".replace("  - \n    ", "  - ")


@pytest.mark.parametrize("text, field", [
    ("version: 2\nrules: []\n", "version"),
    ("version: true\nrules: []\n", "version"),
    ("version: 1\nrules: {}\n", "rules"),
    ("version: 1\nrules: []\nextra: 1\n", "significance.yaml"),
    (_rule(unknown="x"), "rules[0]"),
    (_rule(id="BAD ID"), "rules[0].id"),
    (_rule(match="("), "rules[0].match"),
    (_rule(flags="x"), "rules[0].flags"),
    (_rule(status="fail"), "rules[0].status"),
    (_rule(dedupe="all"), "rules[0].dedupe"),
    (_rule(stop="maybe"), "rules[0].stop"),
    (_rule(max_matches=0), "rules[0].max_matches"),
    (_rule(max_matches=11), "rules[0].max_matches"),
    (_rule(title="{bogus}"), "rules[0].title"),
    (_rule(match="(a)", title="{g2}"), "rules[0].title"),
    (_rule(match="(?P<x>a)", title="{g:y}"), "rules[0].title"),
    (_rule(title="open {"), "rules[0].title"),
])
def test_rule_validation_errors(text, field):
    with pytest.raises(RuleConfigError) as info:
        parse_rules(text)
    assert info.value.field == field


def test_legacy_lane_field_is_accepted_and_ignored():
    rules = parse_rules(_rule(lane="last"))
    specs = evaluate(rules, "abc", trigger_node_id="N1", existing_keys=set())
    assert len(specs) == 1
    assert "lane" not in specs[0]


def test_duplicate_rule_ids_and_duplicate_yaml_keys():
    with pytest.raises(RuleConfigError, match="duplicate rule id"):
        parse_rules("version: 1\nrules:\n  - {id: a, match: x, kind: k}\n"
                    "  - {id: a, match: y, kind: k}\n")
    with pytest.raises(RuleConfigError, match="invalid YAML"):
        parse_rules("version: 1\nversion: 1\nrules: []\n")


async def test_missing_file_is_valid(make_service):
    _store, service = make_service()
    result = await open_chain(service)
    assert result["rules_loaded"] == []


def test_template_placeholders():
    rules = parse_rules(
        "version: 1\nrules:\n"
        "  - id: r1\n"
        "    match: 'user=(?P<name>\\w+) n=(\\d+)'\n"
        "    kind: cred\n"
        "    title: 'user {g:name} n {g2} kind {kind} rule {rule} "
        "node {node} match {match}'\n",
    )
    specs = evaluate(rules, "user=alice n=7", trigger_node_id="N1",
                     existing_keys=set())
    assert specs[0]["title"] == (
        "user alice n 7 kind cred rule r1 node N1 match user=alice n=7"
    )


def test_dedupe_stop_and_max_matches():
    rules = parse_rules(
        "version: 1\nrules:\n"
        "  - id: first\n"
        "    match: 'X(\\d)'\n"
        "    kind: hit\n"
        "    title: 'hit {g1}'\n"
        "    max_matches: 2\n"
        "  - id: second\n"
        "    match: 'X'\n"
        "    kind: other\n",
    )
    specs = evaluate(rules, "X1 X2 X3", trigger_node_id=None, existing_keys=set())
    assert [s["significance"]["value"] for s in specs] == ["X1", "X2"]
    assert {s["significance"]["rule_id"] for s in specs} == {"first"}
    again = evaluate(rules, "X1 X2", trigger_node_id=None,
                     existing_keys={"hit:X1", "hit:X2"})
    assert again == []


def test_stop_false_allows_later_rules():
    rules = parse_rules(
        "version: 1\nrules:\n"
        "  - {id: a, match: 'z', kind: one, stop: false}\n"
        "  - {id: b, match: 'z', kind: two}\n",
    )
    specs = evaluate(rules, "z", trigger_node_id=None, existing_keys=set())
    assert [s["significance"]["kind"] for s in specs] == ["one", "two"]


async def test_flag_rule_creates_milestone_and_edge(make_service):
    store, service = make_service(rules=FLAG_RULES)
    await open_chain(service)
    result = await service.add("c1", "tester", nodes=[
        {"id": "V1", "type": "info", "status": "success",
         "title": "portal", "lines": ["found POCTF{abcd}"]},
    ])
    assert result["milestones"][0]["id"] == "FLAG"
    projection = store.render_projection("c1")
    milestone = next(n for n in projection["nodes"] if n["id"] == "FLAG")
    assert milestone["significance"] == {"kind": "flag", "value": "POCTF{abcd}",
                                         "rule_id": "flag"}
    assert {"from": "V1", "to": "FLAG", "kind": "success", "label": "",
            "style": ""} in projection["edges"]

    again = await service.add("c1", "tester", nodes=[
        {"type": "info", "status": "success", "title": "repeat",
         "lines": ["POCTF{abcd}"]}])
    assert again["milestones"] == []
    assert len([n for n in store.render_projection("c1")["nodes"]
                if n["type"] == "milestone"]) == 1


async def test_milestone_ids_flag2_and_ms(make_service):
    store, service = make_service(rules=FLAG_RULES)
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"type": "info", "status": "success", "title": "a",
         "lines": ["POCTF{aaaa}"]},
        {"type": "info", "status": "success", "title": "b",
         "lines": ["POCTF{bbbb}"]},
    ])
    ids = [n["id"] for n in store.render_projection("c1")["nodes"]
           if n["type"] == "milestone"]
    assert ids == ["FLAG", "FLAG2"]

    await service.milestone("c1", "tester", title="root", kind="root", value="uid=0")
    await service.milestone("c1", "tester", title="root2", kind="root", value="uid=0")
    ids = [n["id"] for n in store.render_projection("c1")["nodes"]
           if n["type"] == "milestone"]
    assert ids[-2:] == ["MS1", "MS2"]


async def test_observe_triggers_rules_without_edge(make_service):
    store, service = make_service(rules=FLAG_RULES)
    await open_chain(service)
    result = await service.observe("c1", "tester", kind="tool.bash",
                                   summary="curl -> POCTF{zzzz}")
    assert [m["id"] for m in result["detections"]] == ["FLAG"]
    projection = store.render_projection("c1")
    assert projection["edges"] == []
    assert store.observations("c1")[0]["summary"].endswith("POCTF{zzzz}")


async def test_update_rescans_only_on_text_change(make_service):
    store, service = make_service(rules=FLAG_RULES)
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "info", "status": "ready", "title": "probe"}])
    result = await service.update("c1", "tester", "A", status="success")
    assert result["milestones"] == []
    result = await service.update("c1", "tester", "A", lines=["POCTF{eeee}"])
    assert [m["id"] for m in result["milestones"]] == ["FLAG"]


async def test_archived_nodes_do_not_trigger(make_service):
    store, service = make_service(rules=FLAG_RULES)
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"id": "A", "type": "info", "status": "fail", "title": "dead"}])
    await service.archive("c1", "tester", "A")
    result = await service.update("c1", "tester", "A", lines=["POCTF{ffff}"])
    assert result["milestones"] == []


async def test_invalid_rules_block_open_and_write(make_service):
    _store, service = make_service()
    write_rules(service.store.root, "c1", "version: 1\nrules:\n  - {id: x, match: '(', kind: k}\n")
    with pytest.raises(RuleConfigError) as info:
        await open_chain(service)
    assert info.value.field == "rules[0].match"


async def test_rule_milestones_replay_identically(make_service, root):
    from attackgraph.store import GraphStore

    store, service = make_service(rules=FLAG_RULES)
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"type": "info", "status": "success", "title": "a",
         "lines": ["POCTF{aaaa}"]}])
    before = store.render_projection("c1")
    log = (root / "c1" / "events.jsonl").read_text().splitlines()
    assert any('"rule_id":"flag"' in line for line in log)
    reloaded = GraphStore(root, clock=lambda: FIXED_TS)
    reloaded.load_all()
    assert reloaded.render_projection("c1") == before
