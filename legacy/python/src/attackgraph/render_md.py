"""Deterministic Markdown snapshot (DESIGN §10.3)."""

from __future__ import annotations


def _one_line(text: str) -> str:
    return " ".join(str(text).split())


def render_snapshot(projection: dict, *, max_tokens: int = 2000) -> str:
    max_tokens = max(100, min(100_000, int(max_tokens)))
    nodes = projection["nodes"]
    visible = [n for n in nodes if not n.get("archived")]
    archived = len(nodes) - len(visible)
    counts: dict[str, int] = {}
    for node in visible:
        counts[node["status"]] = counts.get(node["status"], 0) + 1
    progress = " ".join(f"{k}={v}" for k, v in sorted(counts.items()))
    milestones = [n for n in visible if n["type"] == "milestone"]

    lines: list[str] = [
        f"# {_one_line(projection['title'])} — rev {projection['revision']}",
        f"chain: {projection['chain']}  agent: {projection.get('agent') or '-'}",
        f"progress: {progress or 'none'} | milestones={len(milestones)} | "
        f"archived={archived}",
        "",
        "## nodes",
    ]

    def add_nodes(items: list[dict]) -> None:
        for node in items:
            head = (f"- `{node['id']}` [{node['type'].upper()}/{node['status'].upper()}] "
                    f"{_one_line(node['title'])}")
            lines.append(head)
            for detail in node.get("lines", []):
                lines.append(f"  - {_one_line(detail)}")
            refs = node.get("refs") or []
            if refs:
                lines.append(f"  - refs: {', '.join(refs)}")
            significance = node.get("significance")
            if significance:
                suffix = f" (rule={significance['rule_id']})" if significance.get(
                    "rule_id") else ""
                lines.append(f"  - significance: {significance['kind']}="
                             f"{_one_line(significance['value'])}{suffix}")

    add_nodes(visible)
    lines.append("")

    if projection["edges"]:
        lines.append("## edges")
        for edge in projection["edges"]:
            extras = [edge["kind"]]
            if edge.get("style") == "dashed":
                extras.append("dashed")
            if edge.get("label"):
                extras.append(_one_line(edge["label"]))
            lines.append(f"- `{edge['from']}` -> `{edge['to']}` ({', '.join(extras)})")
        lines.append("")

    text = "\n".join(lines).rstrip() + "\n"
    limit_chars = max_tokens * 4
    if len(text) > limit_chars:
        cut = text[:limit_chars].rfind("\n")
        if cut < limit_chars // 2:
            cut = limit_chars
        text = text[:cut].rstrip() + "\n… (truncated)\n"
    return text
