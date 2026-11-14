"""Streamable HTTP MCP app construction (SDK v2)."""

from __future__ import annotations

from mcp.server import MCPServer
from mcp.server.transport_security import TransportSecuritySettings

LOOPBACK = ("127.0.0.1", "::1", "localhost")


def is_loopback(host: str) -> bool:
    return host in LOOPBACK


def build_http_mcp_app(mcp: MCPServer, *, host: str = "127.0.0.1",
                       allowed_hosts: list[str] | None = None):
    """Return the Starlette app to mount at `/` (its endpoint is `/mcp`).

    The caller must enter `mcp.session_manager.run()` in the host lifespan:
    a mounted sub-app's lifespan is never executed.
    """
    if allowed_hosts:
        security = TransportSecuritySettings(
            enable_dns_rebinding_protection=True,
            allowed_hosts=allowed_hosts,
            allowed_origins=[f"http://{h}" for h in allowed_hosts]
            + [f"https://{h}" for h in allowed_hosts],
        )
    elif not is_loopback(host):
        # Containers commonly send Host headers that fail the SDK's loopback
        # allowlist. Bearer auth is mandatory on non-loopback binds.
        security = TransportSecuritySettings(enable_dns_rebinding_protection=False)
    else:
        security = None
    return mcp.streamable_http_app(
        streamable_http_path="/mcp",
        json_response=False,
        stateless_http=False,
        transport_security=security,
        host=host,
    )
