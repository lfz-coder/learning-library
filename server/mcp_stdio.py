"""Lightweight stdio MCP bridge forwarding JSON-RPC 2.0 to the local learning-library HTTP server.

Usage:
    LEARNING_LIBRARY_MCP_TOKEN="ll_mcp_..." python3 -m server.mcp_stdio

Optional env vars:
    LEARNING_LIBRARY_URL   Default: http://127.0.0.1:8787/mcp
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from typing import Any

DEFAULT_ENDPOINT = "http://127.0.0.1:8787/mcp"


def _write_stdout(payload: Any) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _forward(endpoint: str, token: str, raw_body: bytes) -> tuple[int, bytes]:
    req = urllib.request.Request(
        endpoint,
        data=raw_body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def main() -> int:
    token = (os.environ.get("LEARNING_LIBRARY_MCP_TOKEN") or "").strip()
    endpoint = (os.environ.get("LEARNING_LIBRARY_URL") or DEFAULT_ENDPOINT).strip()
    if not token:
        sys.stderr.write(
            "[learning-library mcp_stdio] Missing LEARNING_LIBRARY_MCP_TOKEN environment variable.\n"
        )
        sys.stderr.flush()
        return 1

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id: Any = None
        try:
            parsed = json.loads(line)
            if isinstance(parsed, dict):
                req_id = parsed.get("id")
        except ValueError as exc:
            _write_stdout(
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": f"Parse error: {exc}"},
                }
            )
            continue

        try:
            status, body = _forward(endpoint, token, line.encode("utf-8"))
        except Exception as exc:
            if req_id is not None:
                _write_stdout(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {
                            "code": -32000,
                            "message": f"Failed to reach learning-library MCP endpoint ({endpoint}): {exc}",
                        },
                    }
                )
            continue

        if status == 202 or not body.strip():
            continue

        try:
            resp_json = json.loads(body.decode("utf-8"))
        except ValueError:
            if req_id is not None:
                _write_stdout(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {
                            "code": -32000,
                            "message": f"Unexpected HTTP {status} response from MCP endpoint",
                        },
                    }
                )
            continue

        if status >= 400 and isinstance(resp_json, dict) and "jsonrpc" not in resp_json:
            if req_id is not None:
                _write_stdout(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {
                            "code": -32001 if status in (401, 403) else -32000,
                            "message": str(resp_json.get("error") or f"HTTP {status}"),
                        },
                    }
                )
            continue

        _write_stdout(resp_json)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
