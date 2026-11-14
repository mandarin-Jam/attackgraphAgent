from __future__ import annotations

import pytest

from attackgraph.errors import RuleConfigError
from attackgraph.redact import Redactor, load_redactor

from .conftest import open_chain


def test_builtin_patterns_and_flag_preservation():
    redactor = Redactor()
    text = ("session=abc123 eyJhbGciOi.eyJzdWIi.sig "
            "-----BEGIN RSA PRIVATE KEY-----\nsecret\n"
            "-----END RSA PRIVATE KEY----- POCTF{keepme}")
    cleaned = redactor.redact(text)
    assert "abc123" not in cleaned
    assert "eyJhbGciOi" not in cleaned
    assert "secret" not in cleaned
    assert "POCTF{keepme}" in cleaned


def test_custom_redaction_file(root):
    (root / "redaction.yaml").write_text("patterns:\n  - 'LEVIT\\d*\\.[^\\s]+'\n")
    redactor = load_redactor(root / "redaction.yaml")
    assert "LEVIT7" not in redactor.redact("token LEVIT7.abc.def end")


@pytest.mark.parametrize("body, field", [
    ("patterns: nope\n", "patterns"),
    ("patterns:\n  - '('\n", "patterns[0]"),
    ("unknown: []\n", "redaction.yaml"),
])
def test_invalid_redaction_config(root, body, field):
    path = root / "redaction.yaml"
    path.write_text(body)
    with pytest.raises(RuleConfigError) as info:
        load_redactor(path)
    assert info.value.field == field


async def test_store_persists_redacted_text(make_service, root):
    store, service = make_service()
    await open_chain(service)
    await service.add("c1", "tester", nodes=[
        {"type": "info", "status": "success", "title": "auth",
         "lines": ["session=abcd1234", "POCTF{visible}"]}])
    await service.observe("c1", "tester", kind="tool.bash",
                          summary="cookie session=zzzz; body")
    log = (root / "c1" / "events.jsonl").read_text()
    assert "abcd1234" not in log
    assert "session=zzzz" not in log
    assert "POCTF{visible}" in log
    nodes = store.render_projection("c1")["nodes"]
    assert nodes[0]["lines"] == ["session=<REDACTED>", "POCTF{visible}"]
