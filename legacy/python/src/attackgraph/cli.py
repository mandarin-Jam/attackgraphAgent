"""`agd` (daemon) and `agctl` (local validation/export)."""

from __future__ import annotations

import argparse
import asyncio
import os
import shutil
import sys
from pathlib import Path

import uvicorn

from .daemon import DEFAULT_ROOT, create_app
from .errors import GraphError
from .mcp_http import is_loopback
from .redact import load_redactor
from .service import GraphService
from .store import GraphStore


class _GracefulServer(uvicorn.Server):
    """End SSE streams before uvicorn waits for connections to drain.

    Uvicorn runs the lifespan shutdown only *after* waiting for open
    connections, so closing subscribers there is too late for a long-lived
    `/stream` response.
    """

    def __init__(self, config: uvicorn.Config, store: GraphStore) -> None:
        super().__init__(config)
        self._store = store

    async def shutdown(self, sockets: list | None = None) -> None:
        self._store.bus.close_all()
        await asyncio.sleep(0.1)
        await super().shutdown(sockets)


def main_daemon(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="agd", description="AttackGraph daemon")
    parser.add_argument("--root", default=os.environ.get("AGG_ROOT", DEFAULT_ROOT))
    parser.add_argument("--host", default=os.environ.get("AGG_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("AGG_PORT", "8787")))
    parser.add_argument("--token", default=os.environ.get("AGG_TOKEN"))
    parser.add_argument("--heartbeat", type=float, default=15.0,
                        help="SSE heartbeat seconds")
    parser.add_argument("--allowed-hosts", default=os.environ.get("AGG_ALLOWED_HOSTS", ""),
                        help="comma-separated host allowlist for non-loopback binds")
    args = parser.parse_args(argv)

    if os.environ.get("WEB_CONCURRENCY", "1") not in ("", "1"):
        parser.error("agp requires a single worker (WEB_CONCURRENCY must be 1)")
    if not is_loopback(args.host) and not args.token:
        parser.error("non-loopback bind requires AGG_TOKEN / --token")

    allowed = [h.strip() for h in args.allowed_hosts.split(",") if h.strip()]
    app = create_app(root=args.root, token=args.token, host=args.host,
                     heartbeat=args.heartbeat, allowed_hosts=allowed or None)
    config = uvicorn.Config(
        app, host=args.host, port=args.port, workers=1,
        log_level="info", access_log=False,
        # The viewer holds long-lived SSE streams; do not let them block a
        # systemd stop/restart for 90 seconds.
        timeout_graceful_shutdown=5,
    )
    _GracefulServer(config, app.state.store).run()


def _root_store(args: argparse.Namespace) -> GraphStore:
    root = Path(args.root).expanduser()
    store = GraphStore(root, redactor=load_redactor(root / "redaction.yaml"))
    store.load_all()
    return store


def main_ctl(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="agctl", description="AttackGraph local tools")
    sub = parser.add_subparsers(dest="command", required=True)

    rules = sub.add_parser("rules", help="inspect significance rules")
    rules_sub = rules.add_subparsers(dest="rules_command", required=True)
    check = rules_sub.add_parser("check", help="validate significance.yaml offline")
    check.add_argument("--root", default=DEFAULT_ROOT)
    check.add_argument("--chain", required=True)

    export = sub.add_parser("export", help="render a chain from disk")
    export.add_argument("--root", default=DEFAULT_ROOT)
    export.add_argument("--chain", required=True)
    export.add_argument("--format", choices=("svg", "markdown"), default="svg")
    export.add_argument("--out", default=None)

    chains = sub.add_parser("chains", help="list chains in a data root")
    chains.add_argument("--root", default=DEFAULT_ROOT)

    args = parser.parse_args(argv)
    try:
        if args.command == "rules":
            store = _root_store(args)
            rule_set = store.rules_for(args.chain)
            print(f"ok: {len(rule_set.rules)} rule(s)")
            for rule in rule_set.rules:
                print(f"  - {rule.id} (kind={rule.kind}, "
                      f"max_matches={rule.max_matches})")
        elif args.command == "export":
            store = _root_store(args)
            service = GraphService(store)
            result = service.export(args.chain, args.format)
            if args.out:
                source = Path(result["path"])
                target = Path(args.out).expanduser()
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, target)
                print(target)
            else:
                print(result["path"])
        elif args.command == "chains":
            store = _root_store(args)
            for chain in store.list_chains():
                print(f"{chain['chain']}\trev {chain['revision']}\t"
                      f"{chain['nodes']} nodes\t{chain['title']}")
    except (GraphError, KeyError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":  # pragma: no cover
    main_ctl()
