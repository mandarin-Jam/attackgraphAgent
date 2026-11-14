from __future__ import annotations

import pytest

from attackgraph.cli import main_ctl, main_daemon

from .conftest import FLAG_RULES, open_chain, write_rules


async def _chain_with_data(make_service):
    store, service = make_service(rules=FLAG_RULES)
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"type": "info", "status": "success", "title": "portal",
         "lines": ["POCTF{abcd}"]}])
    return store, service


async def test_rules_check_ok(make_service, capsys):
    store, _service = await _chain_with_data(make_service)
    main_ctl(["rules", "check", "--root", str(store.root), "--chain", "c1"])
    out = capsys.readouterr().out
    assert "ok: 1 rule(s)" in out


async def test_rules_check_reports_field(root, make_service, capsys):
    store, service = make_service(rules=FLAG_RULES)
    await open_chain(service)
    write_rules(root, "c1", "version: 1\nrules:\n"
                           "  - {id: x, match: '(', kind: k}\n")
    with pytest.raises(SystemExit) as info:
        main_ctl(["rules", "check", "--root", str(root), "--chain", "c1"])
    assert info.value.code == 1
    assert "rules[0].match" in capsys.readouterr().err


async def test_export_and_chains(root, make_service, capsys, tmp_path):
    await _chain_with_data(make_service)
    out = tmp_path / "graph.svg"
    main_ctl(["export", "--root", str(root), "--chain", "c1", "--format", "svg",
              "--out", str(out)])
    assert out.read_bytes().startswith(b"<?xml")
    capsys.readouterr()

    main_ctl(["export", "--root", str(root), "--chain", "c1",
              "--format", "markdown"])
    assert ".md" in capsys.readouterr().out

    main_ctl(["chains", "--root", str(root)])
    assert "c1" in capsys.readouterr().out


async def test_ctl_unknown_chain(root, capsys):
    with pytest.raises(SystemExit) as info:
        main_ctl(["rules", "check", "--root", str(root), "--chain", "ghost"])
    assert info.value.code == 1
    assert "chain not found" in capsys.readouterr().err


def test_daemon_requires_token_off_loopback(root, monkeypatch):
    monkeypatch.delenv("AGG_TOKEN", raising=False)
    with pytest.raises(SystemExit) as info:
        main_daemon(["--root", str(root), "--host", "0.0.0.0"])
    assert info.value.code == 2


def test_daemon_rejects_multiple_workers(root, monkeypatch):
    monkeypatch.setenv("WEB_CONCURRENCY", "2")
    with pytest.raises(SystemExit) as info:
        main_daemon(["--root", str(root)])
    assert info.value.code == 2
