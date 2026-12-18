"""MCP configuration persistence and constant-time bearer/API-key authentication."""
from __future__ import annotations

import hmac
from pathlib import Path
import secrets
from typing import Any, Mapping

from .task_store import TaskStore, utc_now

_PROJECT_ROOT = Path(__file__).resolve().parents[1]

MCP_TOKEN_PREFIX = "ll_mcp_"
META_ENABLED = "mcp_enabled"
META_TOKEN = "mcp_token"
META_TOKEN_UPDATED_AT = "mcp_token_updated_at"
META_LAST_USED_AT = "mcp_last_used_at"
META_CALL_COUNT = "mcp_call_count"

_ALL_META_KEYS = (
    META_ENABLED,
    META_TOKEN,
    META_TOKEN_UPDATED_AT,
    META_LAST_USED_AT,
    META_CALL_COUNT,
)


class McpAuthError(PermissionError):
    """Authentication or enablement failure for an MCP request."""

    def __init__(self, message: str, status: int = 401, headers: dict[str, str] | None = None):
        super().__init__(message)
        self.status = status
        self.headers = headers or {}


def generate_mcp_token() -> str:
    return f"{MCP_TOKEN_PREFIX}{secrets.token_urlsafe(32)}"


def _parse_call_count(raw: str | None) -> int:
    try:
        return max(0, int(raw or "0"))
    except (TypeError, ValueError):
        return 0


def ensure_mcp_config(store: TaskStore) -> dict[str, Any]:
    """Ensure MCP metadata is initialized in app_meta and return the current config."""
    with store.lock:
        meta = store.get_meta_many(_ALL_META_KEYS)
        updates: dict[str, str] = {}

        if META_ENABLED not in meta or meta[META_ENABLED] not in ("0", "1"):
            meta[META_ENABLED] = "1"
            updates[META_ENABLED] = "1"

        if not meta.get(META_TOKEN):
            now = utc_now()
            token = generate_mcp_token()
            meta[META_TOKEN] = token
            meta[META_TOKEN_UPDATED_AT] = now
            updates[META_TOKEN] = token
            updates[META_TOKEN_UPDATED_AT] = now
        elif not meta.get(META_TOKEN_UPDATED_AT):
            now = utc_now()
            meta[META_TOKEN_UPDATED_AT] = now
            updates[META_TOKEN_UPDATED_AT] = now

        if META_CALL_COUNT not in meta:
            meta[META_CALL_COUNT] = "0"
            updates[META_CALL_COUNT] = "0"

        if updates:
            store.set_meta_many(updates)

    return {
        "enabled": meta[META_ENABLED] == "1",
        "token": meta[META_TOKEN],
        "tokenUpdatedAt": meta.get(META_TOKEN_UPDATED_AT) or None,
        "lastUsedAt": meta.get(META_LAST_USED_AT) or None,
        "callCount": _parse_call_count(meta.get(META_CALL_COUNT)),
    }


def set_mcp_enabled(store: TaskStore, enabled: bool) -> dict[str, Any]:
    if not isinstance(enabled, bool):
        raise ValueError("enabled 参数应为布尔值")
    ensure_mcp_config(store)
    store.set_meta(META_ENABLED, "1" if enabled else "0")
    return ensure_mcp_config(store)


def rotate_mcp_token(store: TaskStore) -> dict[str, Any]:
    ensure_mcp_config(store)
    now = utc_now()
    new_token = generate_mcp_token()
    store.set_meta_many({
        META_TOKEN: new_token,
        META_TOKEN_UPDATED_AT: now,
    })
    return ensure_mcp_config(store)


def record_mcp_call(store: TaskStore) -> None:
    with store.lock, store.db() as conn:
        row = conn.execute("SELECT value FROM app_meta WHERE key=?", (META_CALL_COUNT,)).fetchone()
        count = _parse_call_count(row["value"] if row else "0") + 1
        now = utc_now()
        conn.executemany(
            "INSERT OR REPLACE INTO app_meta(key, value) VALUES(?, ?)",
            [
                (META_LAST_USED_AT, now),
                (META_CALL_COUNT, str(count)),
            ],
        )


def _get_header_ci(headers: Mapping[str, str] | Any, name: str) -> str:
    val = headers.get(name)
    if isinstance(val, str) and val:
        return val
    target = name.lower()
    if hasattr(headers, "items"):
        for k, v in headers.items():
            if isinstance(k, str) and k.lower() == target and isinstance(v, str) and v:
                return v
    return ""


def extract_api_key(headers: Mapping[str, str] | Any) -> str | None:
    """Extract token from Authorization: Bearer <token> or X-API-Key: <token>."""
    if headers is None:
        return None
    auth = _get_header_ci(headers, "Authorization")
    if auth.strip():
        parts = auth.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer" and parts[1].strip():
            return parts[1].strip()
    api_key = _get_header_ci(headers, "X-API-Key")
    if api_key.strip():
        return api_key.strip()
    return None


def authenticate_mcp_request(store: TaskStore, headers: Mapping[str, str] | Any) -> dict[str, Any]:
    """Validate that MCP is enabled and the provided key matches in constant time."""
    cfg = ensure_mcp_config(store)
    if not cfg["enabled"]:
        raise McpAuthError("MCP service is disabled", status=403)
    provided = extract_api_key(headers)
    expected = cfg["token"]
    if not provided or not isinstance(expected, str) or not hmac.compare_digest(provided, expected):
        raise McpAuthError(
            "Invalid or missing MCP API key",
            status=401,
            headers={"WWW-Authenticate": "Bearer"},
        )
    return cfg


def build_mcp_config_payload(
    store: TaskStore,
    *,
    endpoint_url: str,
    tools: list[dict[str, Any]],
) -> dict[str, Any]:
    cfg = ensure_mcp_config(store)
    return {
        "enabled": cfg["enabled"],
        "token": cfg["token"],
        "tokenUpdatedAt": cfg["tokenUpdatedAt"],
        "lastUsedAt": cfg["lastUsedAt"],
        "callCount": cfg["callCount"],
        "endpointUrl": endpoint_url,
        "stdioCommand": "python3 -m server.mcp_stdio",
        "projectDir": str(_PROJECT_ROOT),
        "tools": tools,
    }
