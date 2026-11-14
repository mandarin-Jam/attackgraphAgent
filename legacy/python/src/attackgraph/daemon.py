"""agd: the single-writer daemon (DESIGN §8, §11).

One process owns the write path.  HTTP exists for the stdio bridge and the
read-only viewer; MCP is the only write semantics.
"""

from __future__ import annotations

import asyncio
import fcntl
import hmac
import json
import os
from contextlib import asynccontextmanager
from importlib.resources import files
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from .errors import ChainNotFound, GraphError, RevisionConflict, RuleConfigError
from .mcp_http import build_http_mcp_app, is_loopback
from .mcp_tools import LocalBackend, build_mcp
from .redact import load_redactor
from .service import GraphService
from .store import GraphStore

DEFAULT_ROOT = "~/.local/share/attackgraph"


class BearerAuth:
    """Pure ASGI bearer middleware (safe for long-lived SSE streams)."""

    def __init__(self, app: ASGIApp, token: str) -> None:
        self.app = app
        self.expected = f"Bearer {token}".encode()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope.get("path") == "/healthz":
            await self.app(scope, receive, send)
            return
        headers = dict(scope.get("headers") or [])
        provided = headers.get(b"authorization", b"")
        if not hmac.compare_digest(provided, self.expected):
            body = b'{"error":{"code":"unauthorized","message":"bearer token required"}}'
            await send({
                "type": "http.response.start",
                "status": 401,
                "headers": [(b"content-type", b"application/json"),
                            (b"www-authenticate", b"Bearer"),
                            (b"content-length", str(len(body)).encode())],
            })
            await send({"type": "http.response.body", "body": body})
            return
        await self.app(scope, receive, send)


def _error(status: int, exc: GraphError) -> JSONResponse:
    return JSONResponse({"ok": False, "error": exc.as_dict()}, status_code=status)


def _viewer_html() -> str:
    return files("attackgraph").joinpath("viewer.html").read_text(encoding="utf-8")


def create_app(
    *,
    root: str | Path,
    token: str | None = None,
    host: str = "127.0.0.1",
    heartbeat: float = 15.0,
    allowed_hosts: list[str] | None = None,
) -> FastAPI:
    if not is_loopback(host) and not token:
        raise ValueError("non-loopback binds require a bearer token")
    root_path = Path(root).expanduser()
    redactor = load_redactor(root_path / "redaction.yaml")
    store = GraphStore(root_path, redactor=redactor)
    service = GraphService(store)
    mcp = build_mcp(LocalBackend(service))
    mcp_app = build_http_mcp_app(mcp, host=host, allowed_hosts=allowed_hosts)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        root_path.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(root_path, 0o700)
        except OSError:
            pass
        lock_fd = os.open(root_path / ".agd.lock", os.O_CREAT | os.O_RDWR, 0o600)
        try:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                raise RuntimeError(
                    f"another agd is already using {root_path}"
                ) from exc
            store.load_all()
            async with mcp.session_manager.run():
                yield
        finally:
            # End long-lived SSE streams before uvicorn waits for connections
            # to close; otherwise a stop/restart blocks until the kill timeout.
            store.bus.close_all()
            await asyncio.sleep(0.05)
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(lock_fd)

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None,
                  openapi_url=None)
    app.state.store = store
    app.state.service = service

    if token:
        app.add_middleware(BearerAuth, token=token)

    def current_agent(request: Request, body_agent: str | None = None) -> str:
        return body_agent or request.headers.get("x-agg-agent") or "unknown"

    @app.exception_handler(GraphError)
    async def graph_error_handler(request: Request, exc: GraphError):
        if isinstance(exc, ChainNotFound):
            status = 404
        elif isinstance(exc, RevisionConflict):
            status = 409
        else:
            status = 400
        return _error(status, exc)

    @app.post("/v1/chains/{chain}/open")
    async def open_chain(chain: str, request: Request):
        body = await _json_body(request)
        return await service.open(
            chain,
            title=body.get("title"),
            agent=current_agent(request, body.get("agent")),
        )

    @app.post("/v1/chains/{chain}/events")
    async def submit_events(chain: str, request: Request):
        body = await _json_body(request)
        ops = body.get("ops")
        if not isinstance(ops, list):
            return _bad_request("ops must be a list", "ops")
        result = await store.submit(
            chain,
            current_agent(request, body.get("agent")),
            ops,
            body.get("client_event_id"),
        )
        result.pop("seqs", None)
        return result

    @app.get("/v1/chains")
    async def list_chains():
        return {"chains": store.list_chains()}

    @app.get("/v1/chains/{chain}/status")
    async def status(chain: str):
        return service.status(chain)

    @app.post("/v1/chains/{chain}/summary")
    async def summary(chain: str, request: Request):
        body = await _json_body(request)
        result = await service.summary(
            chain,
            current_agent(request, body.get("agent")),
            title=body.get("title"),
            lines=body.get("lines"),
            status=body.get("status", "success"),
            node_ids=body.get("node_ids"),
            client_event_id=body.get("client_event_id"),
        )
        result.pop("seqs", None)
        return result

    @app.get("/v1/chains/{chain}/snapshot")
    async def snapshot(chain: str, format: str = "json", max_tokens: int = 2000):
        fmt = format.lower()
        if fmt in ("markdown", "md"):
            return PlainTextResponse(service.snapshot(chain, max_tokens=max_tokens,
                                                      fmt="md"),
                                     media_type="text/markdown; charset=utf-8")
        if fmt == "json":
            return JSONResponse(service.snapshot(chain, fmt="json"))
        raise GraphError("format must be markdown or json", field="format")

    @app.get("/v1/chains/{chain}/svg")
    async def svg(chain: str, rev: int | None = None):
        data = service.svg(chain, rev)
        response = Response(data, media_type="image/svg+xml")
        response.headers["Cache-Control"] = "no-cache"
        projection_rev = store.require(chain)["revision"]
        response.headers["ETag"] = f'"rev-{rev if rev is not None else projection_rev}"'
        return response

    @app.post("/v1/chains/{chain}/export")
    async def export(chain: str, request: Request):
        body = await _json_body(request)
        return service.export(chain, str(body.get("format", "svg")))

    @app.get("/v1/chains/{chain}/stream")
    async def stream(chain: str):
        store.require(chain)

        async def events():
            token_id, queue = store.bus.subscribe(chain)
            try:
                revision = store.require(chain)["revision"]
                yield _sse(chain, revision)
                while True:
                    try:
                        message = await asyncio.wait_for(queue.get(), timeout=heartbeat)
                    except TimeoutError:
                        yield ": heartbeat\n\n"
                    else:
                        if message is None:  # dropped for falling behind
                            break
                        yield _sse(chain, message["revision"])
            finally:
                store.bus.unsubscribe(token_id)

        return StreamingResponse(events(), media_type="text/event-stream", headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        })

    @app.get("/healthz")
    async def healthz():
        return {"ok": True}

    @app.get("/")
    async def viewer():
        return Response(_viewer_html(), media_type="text/html; charset=utf-8", headers={
            "Content-Security-Policy": (
                "default-src 'self'; img-src 'self' data:; "
                "script-src 'unsafe-inline'; style-src 'unsafe-inline'"
            ),
            "X-Content-Type-Options": "nosniff",
        })

    # Must be last: the mounted MCP app owns `/mcp` and its own fallbacks.
    app.mount("/", mcp_app)
    return app


def _sse(chain: str, revision: int) -> str:
    payload = json.dumps({"chain": chain, "revision": revision},
                         separators=(",", ":"))
    return f"event: revision\nid: {revision}\ndata: {payload}\n\n"


async def _json_body(request: Request) -> dict:
    try:
        body = await request.json()
    except Exception:
        return {}
    return body if isinstance(body, dict) else {}


def _bad_request(message: str, field: str) -> JSONResponse:
    return JSONResponse(
        {"ok": False, "error": {"code": "invalid_event", "message": message,
                                "field": field}},
        status_code=400,
    )


__all__ = ["create_app", "BearerAuth", "RuleConfigError", "DEFAULT_ROOT"]
