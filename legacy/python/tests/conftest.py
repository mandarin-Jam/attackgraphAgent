from __future__ import annotations

import pathlib

import pytest

from attackgraph.service import GraphService
from attackgraph.store import GraphStore

FIXED_TS = "2026-11-13T00:00:00Z"


def fixed_clock() -> str:
    return FIXED_TS


def write_rules(root: pathlib.Path, chain: str, text: str) -> None:
    directory = root / chain
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "significance.yaml").write_text(text, encoding="utf-8")


FLAG_RULES = """\
version: 1
rules:
  - id: flag
    match: 'POCTF\\{[^}\\s]{4,}\\}'
    kind: flag
    title: "FLAG: {match}"
    status: success
"""


@pytest.fixture
def root(tmp_path: pathlib.Path) -> pathlib.Path:
    return tmp_path


@pytest.fixture
def make_service(root: pathlib.Path):
    def _make(chain: str = "c1", rules: str | None = None):
        if rules is not None:
            write_rules(root, chain, rules)
        store = GraphStore(root, clock=fixed_clock)
        store.load_all()
        return store, GraphService(store)

    return _make


async def open_chain(service: GraphService, chain: str = "c1",
                     title: str | None = "Chain"):
    return await service.open(chain, title=title, agent="tester")
