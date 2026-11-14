"""Single-writer event store (DESIGN §7.3).

The daemon is the only process that writes `<root>/<chain>/events.jsonl`.
The file is the sole source of truth; every state in memory is a projection.
"""

from __future__ import annotations

import asyncio
import copy
import json
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .errors import ChainNotFound, OpError, RuleConfigError
from .events import OPS, dump_event, new_event, validate_envelope
from .model import CHAIN_RE, utc_now
from .projection import apply_event, blank_chain, renderable_nodes, snapshot
from .redact import Redactor
from .rules import RuleSet, evaluate, load_rules


class SSEHub:
    """Bounded fan-out to SSE subscribers; slow clients are dropped."""

    def __init__(self, maxsize: int = 16) -> None:
        self._maxsize = maxsize
        self._subs: dict[int, tuple[asyncio.Queue, str | None]] = {}
        self._next = 1

    def subscribe(self, chain: str | None = None) -> tuple[int, asyncio.Queue]:
        queue: asyncio.Queue = asyncio.Queue(maxsize=self._maxsize)
        token = self._next
        self._next += 1
        self._subs[token] = (queue, chain)
        return token, queue

    def unsubscribe(self, token: int) -> None:
        self._subs.pop(token, None)

    def publish(self, message: dict) -> None:
        chain = message.get("chain")
        for token, (queue, wanted) in list(self._subs.items()):
            if wanted is not None and wanted != chain:
                continue
            try:
                queue.put_nowait(message)
            except asyncio.QueueFull:
                # Slow client: close its stream; it must reconnect and pull
                # the full snapshot.  The None sentinel ends the generator.
                self._subs.pop(token, None)
                try:
                    queue.get_nowait()
                    queue.put_nowait(None)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    def close_all(self) -> None:
        """End every SSE stream so shutdown does not wait on long connections."""
        for token, (queue, _wanted) in list(self._subs.items()):
            self._subs.pop(token, None)
            try:
                queue.put_nowait(None)
            except asyncio.QueueFull:
                pass


class GraphStore:
    def __init__(
        self,
        root: str | Path,
        *,
        redactor: Redactor | None = None,
        clock: Callable[[], str] = utc_now,
    ) -> None:
        self.root = Path(root)
        self.redactor = redactor or Redactor()
        self.clock = clock
        self.chains: dict[str, dict] = {}
        self.bus = SSEHub()
        self.warnings: list[dict] = []
        self._locks: dict[str, asyncio.Lock] = {}
        self._rules: dict[str, RuleSet | RuleConfigError] = {}

    # ------------------------------------------------------------------ setup
    def load_all(self) -> None:
        """Replay every chain log; broken lines are skipped with a warning."""
        self.root.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.root, 0o700)
        except OSError:
            pass
        for child in sorted(self.root.iterdir()):
            if not child.is_dir() or not CHAIN_RE.fullmatch(child.name):
                continue
            log = child / "events.jsonl"
            if not log.exists():
                continue
            self.chains[child.name] = self._load_chain(child.name, log)

    def _load_chain(self, chain: str, log: Path) -> dict:
        state = blank_chain(chain)
        raw = log.read_bytes()
        lines = raw.split(b"\n")
        if raw and not raw.endswith(b"\n"):
            lines = lines[:-1]
            self.warnings.append({
                "chain": chain, "line": 0,
                "reason": "trailing fragment without newline (torn write) skipped",
            })
        for number, line in enumerate(lines, start=1):
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError as exc:
                self._warn(chain, number, f"invalid JSON: {exc}")
                continue
            try:
                validate_envelope(event)
                if event["chain"] != chain:
                    raise OpError("event chain does not match directory", field="chain")
                apply_event(state, event)
            except (OpError, ValueError) as exc:
                self._warn(chain, number, str(exc))
        if not state["_created"] and state["revision"] == 0:
            state["title"] = chain
        return state

    def _warn(self, chain: str, line: int, reason: str) -> None:
        self.warnings.append({"chain": chain, "line": line, "reason": reason})

    def _lock(self, chain: str) -> asyncio.Lock:
        if chain not in self._locks:
            self._locks[chain] = asyncio.Lock()
        return self._locks[chain]

    # ------------------------------------------------------------------ rules
    def _rule_path(self, chain: str) -> Path:
        return self.root / chain / "significance.yaml"

    def _load_rules_for(self, chain: str) -> RuleSet:
        if chain in self._rules:
            cached = self._rules[chain]
            if isinstance(cached, RuleConfigError):
                raise cached
            return cached
        try:
            rule_set = load_rules(self._rule_path(chain))
        except RuleConfigError as exc:
            self._rules[chain] = exc
            raise
        self._rules[chain] = rule_set
        return rule_set

    def rules_for(self, chain: str) -> RuleSet:
        state = self.chains.get(chain)
        if state is None:
            raise ChainNotFound(f"chain not found: {chain}", field="chain")
        return self._load_rules_for(chain)

    def rules_loaded(self, chain: str) -> list[str]:
        state = self.chains.get(chain)
        if state is None:
            return []
        try:
            return self.rules_for(chain).ids
        except RuleConfigError:
            return []

    def clear_rules_cache(self) -> None:
        self._rules.clear()

    # ------------------------------------------------------------------ reads
    def require(self, chain: str) -> dict:
        state = self.chains.get(chain)
        if state is None:
            raise ChainNotFound(f"chain not found: {chain}", field="chain")
        return state

    def snapshot(self, chain: str) -> dict:
        return snapshot(self.require(chain))

    def is_duplicate(self, chain: str, client_event_id: str | None) -> bool:
        return bool(client_event_id
                    and client_event_id in self.require(chain)["_client_ids"])

    def list_chains(self) -> list[dict]:
        out = []
        for chain, state in self.chains.items():
            visible = renderable_nodes(state)
            out.append({
                "chain": chain,
                "title": state["title"],
                "agent": state["agent"],
                "revision": state["revision"],
                "nodes": len(visible),
                "edges": len(state["edges"]),
                "summaries": sum(1 for n in visible if n["type"] == "report"),
            })
        return sorted(out, key=lambda item: item["chain"])

    def observations(self, chain: str, limit: int = 50) -> list[dict]:
        return copy.deepcopy(self.require(chain)["observations"][-limit:])

    def context(self, chain: str) -> dict:
        """Compact working context for the agent: what is still running, what
        is unconnected, which summaries exist, and deterministic hints."""
        state = self.require(chain)
        nodes = [n for n in state["nodes"] if not n.get("archived")]
        degree = {n["id"]: 0 for n in nodes}
        for edge in state["edges"]:
            if edge["from"] in degree:
                degree[edge["from"]] += 1
            if edge["to"] in degree:
                degree[edge["to"]] += 1

        summaries = [n["id"] for n in nodes if n["type"] == "report"]
        recent = [
            {"id": n["id"], "type": n["type"], "status": n["status"],
             "title": n["title"], "refs": n.get("refs", [])}
            for n in nodes[-6:]
        ]
        refs = [
            {"id": n["id"], "title": n["title"], "refs": n["refs"]}
            for n in nodes if n.get("refs")
        ]
        hints = _hints(nodes, state["edges"])
        return {
            "revision": state["revision"],
            "title": state["title"],
            "agent": state["agent"],
            "counts": {
                "nodes": len(nodes),
                "edges": len(state["edges"]),
                "milestones": sum(1 for n in nodes if n["type"] == "milestone"),
                "summaries": len(summaries),
            },
            "summaries": summaries,
            "running": [n["id"] for n in nodes if n["status"] == "running"],
            "isolated": [n["id"] for n in nodes if degree[n["id"]] == 0],
            "refs": refs,
            "recent": recent,
            "hints": hints,
        }

    # ------------------------------------------------------------------ writes
    async def open_chain(
        self,
        chain: str,
        *,
        title: str | None = None,
        agent: str = "",
    ) -> dict:
        if not isinstance(chain, str) or not CHAIN_RE.fullmatch(chain):
            raise OpError("invalid chain name", field="chain")
        async with self._lock(chain):
            state = self.chains.get(chain)
            if state is not None and not state["_created"]:
                # An empty/corrupt log directory: treat the chain as unopened.
                self.chains.pop(chain, None)
                state = None
            if state is None:
                # Validate rules before creating anything on disk.
                self._load_rules_for(chain)
                state = blank_chain(chain)
                self.chains[chain] = state
                ops = [{"op": "chain.create",
                        "data": {"title": title or chain,
                                 "agent": agent or ""}}]
                try:
                    result = await self._commit(chain, agent, ops, None, scan=False)
                except Exception:
                    self.chains.pop(chain, None)
                    raise
                rule_set = self.rules_for(chain)
                return {"revision": result["revision"],
                        "rules_loaded": rule_set.ids}

            rule_set = self._load_rules_for(chain)
            data: dict[str, Any] = {}
            if title is not None and title != state["title"]:
                data["title"] = title
            if agent and agent != state["agent"]:
                data["agent"] = agent
            if data:
                await self._commit(chain, agent,
                                   [{"op": "chain.create", "data": data}], None,
                                   scan=False)
            state = self.require(chain)
            return {"revision": state["revision"],
                    "rules_loaded": rule_set.ids}

    async def submit(
        self,
        chain: str,
        agent: str,
        ops: list[dict],
        client_event_id: str | None = None,
    ) -> dict:
        if not isinstance(chain, str) or not CHAIN_RE.fullmatch(chain):
            raise OpError("invalid chain name", field="chain")
        self.require(chain)
        self._load_rules_for(chain)
        async with self._lock(chain):
            return await self._commit(chain, agent, ops, client_event_id, scan=True)

    async def _commit(
        self,
        chain: str,
        agent: str,
        ops: list[dict],
        client_event_id: str | None,
        *,
        scan: bool,
    ) -> dict:
        original = self.require(chain)
        duplicates = 1 if client_event_id and client_event_id in original["_client_ids"] else 0
        if duplicates:
            return self._result(chain, original, duplicates=1)
        if not isinstance(ops, list) or not ops:
            raise OpError("batch must contain at least one operation", field="ops")

        work = copy.deepcopy(original)
        ctx: dict = {}
        events: list[dict] = []
        kept: list[tuple[dict, dict]] = []
        ids: list[str] = []
        changed: list[str] = []
        milestones: list[dict] = []

        for raw in ops:
            if not isinstance(raw, dict):
                raise OpError("each operation must be an object", field="ops")
            op = raw.get("op")
            if op not in OPS:
                raise OpError(f"unknown op: {op!r}", field="op")
            data = raw.get("data")
            if not isinstance(data, dict):
                raise OpError("data must be an object", field="data")
            data = self._sanitize(op, data)
            previous_revision = work["revision"]
            event = new_event(seq=previous_revision + 1, chain=chain, agent=agent,
                              op=op, data=data, client_event_id=None, ts=self.clock())
            info = apply_event(work, event, ctx)
            if not info["changed"]:
                work["revision"] = previous_revision
                continue
            events.append(event)
            kept.append((event, info))
            ids.extend(info["ids"])
            changed.extend(info["ids"])
            milestones.extend(info["milestone_specs"])

        if scan and events:
            rule_set = self._load_rules_for(chain)
            texts: list[tuple[str, str]] = []
            for event, info in kept:
                if event["op"] in ("node.add", "node.update"):
                    for node_id, text in info["node_texts"]:
                        node = next((n for n in work["nodes"] if n["id"] == node_id),
                                    None)
                        if node is not None and not node["archived"]:
                            texts.append((node_id, text))
                elif event["op"] == "observe" and info["observe_text"]:
                    texts.append(("observation", info["observe_text"]))

            keys = set(work["_significance_keys"])
            for node_id, text in texts:
                specs = evaluate(rule_set, text, trigger_node_id=node_id,
                                 existing_keys=keys)
                for spec in specs:
                    mid_data = {
                        "title": spec["title"],
                        "status": spec["status"],
                        "significance": spec["significance"],
                    }
                    milestone_event = new_event(
                        seq=work["revision"] + 1, chain=chain, agent=agent,
                        op="milestone.add", data=mid_data, client_event_id=None,
                        ts=self.clock(),
                    )
                    info = apply_event(work, milestone_event, {})
                    events.append(milestone_event)
                    milestones.extend(info["milestone_specs"])
                    ids.extend(info["ids"])
                    changed.extend(info["ids"])
                    keys.add(f"{spec['significance']['kind']}:{spec['significance']['value']}")
                    trigger = spec.get("trigger")
                    if trigger and any(n["id"] == trigger for n in work["nodes"]):
                        edge_event = new_event(
                            seq=work["revision"] + 1, chain=chain, agent=agent,
                            op="edge.add",
                            data={"from": trigger, "to": info["ids"][0], "kind": "success"},
                            client_event_id=None, ts=self.clock(),
                        )
                        apply_event(work, edge_event, {})
                        events.append(edge_event)
                        changed.extend([trigger, info["ids"][0]])

        if not events:
            return self._result(chain, original, duplicates=0)
        if client_event_id:
            events[0]["client_event_id"] = client_event_id
            work["_client_ids"].add(client_event_id)

        await asyncio.to_thread(self._append_sync, chain, events)
        self.chains[chain] = work
        revision = work["revision"]
        self.bus.publish({"chain": chain, "revision": revision,
                          "ops": sorted({e["op"] for e in events})})
        result = self._result(chain, work, duplicates=0)
        result["ids"] = _dedupe(ids)
        result["seqs"] = [event["seq"] for event in events]
        result["changed"] = _dedupe(changed)
        result["milestones"] = milestones
        result["warnings"] = _hints(
            [n for n in work["nodes"] if not n.get("archived")],
            work["edges"])
        return result

    def _sanitize(self, op: str, data: dict) -> dict:
        """Redact secrets before they reach the log (DESIGN §12)."""
        data = dict(data)
        if op in ("node.add", "node.update", "milestone.add") and "lines" in data:
            lines = data.get("lines")
            if isinstance(lines, list):
                data["lines"] = [self.redactor.redact(x) if isinstance(x, str) else x
                                 for x in lines]
        if op == "observe":
            summary = data.get("summary")
            if isinstance(summary, str):
                data["summary"] = self.redactor.redact(summary)
        return data

    def _result(self, chain: str, state: dict, *, duplicates: int) -> dict:
        return {
            "chain": chain,
            "revision": state["revision"],
            "duplicates": duplicates,
            "ids": [],
            "changed": [],
            "milestones": [],
            "warnings": [],
            "seqs": [],
        }

    def _append_sync(self, chain: str, events: list[dict]) -> None:
        directory = self.root / chain
        created = not directory.exists()
        directory.mkdir(parents=True, exist_ok=True)
        if created:
            os.chmod(directory, 0o700)
        log = directory / "events.jsonl"
        buffer = "".join(dump_event(event) + "\n" for event in events).encode("utf-8")
        fd = os.open(log, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
        try:
            view = memoryview(buffer)
            while view:
                written = os.write(fd, view)
                view = view[written:]
            os.fsync(fd)
        finally:
            os.close(fd)
        if created:
            dir_fd = os.open(directory, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)

    # --------------------------------------------------------------- rendering
    def render_projection(self, chain: str) -> dict:
        return snapshot(self.require(chain))

    def renderable(self, chain: str) -> list[dict]:
        return renderable_nodes(self.require(chain))


def _dedupe(values: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for value in values:
        if value and value not in seen:
            seen.add(value)
            out.append(value)
    return out


def _hints(nodes: list[dict], edges: list[dict]) -> list[str]:
    """Mechanical, deterministic nudges.  They never decide semantics; they
    only surface structure the agent usually forgets to maintain."""
    ids = {n["id"] for n in nodes}
    degree = {nid: 0 for nid in ids}
    for edge in edges:
        if edge["from"] in degree:
            degree[edge["from"]] += 1
        if edge["to"] in degree:
            degree[edge["to"]] += 1

    running = [n["id"] for n in nodes if n["status"] == "running"]
    isolated = [nid for nid in ids if degree[nid] == 0]
    has_summary = any(n["type"] == "report" for n in nodes)
    hints: list[str] = []
    if running:
        hints.append(
            "running nodes are still open: " + ", ".join(running[:8])
            + " — close each with graph_update(status=...)"
        )
    if len(isolated) >= 2:
        hints.append(
            f"{len(isolated)} node(s) have no edges — connect causal/time "
            "order with graph_add(edges=[...])"
        )
    if len(nodes) >= 4 and not has_summary:
        hints.append(
            "no REPORT summary yet — call graph_summary when this task's "
            "result is known"
        )
    return hints
