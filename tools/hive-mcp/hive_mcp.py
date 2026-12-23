#!/usr/bin/env python3
"""hive_mcp.py — stdio MCP shim for the Muteki Hive Streamable HTTP MCP endpoint.

Some MCP clients (Claude Code, Codex, DeepSeek Harness `dsh`) only support
stdio MCP servers. This shim reads newline-delimited JSON-RPC 2.0 messages on
stdin, forwards each request to the Hive's `POST {HIVE_URL}/mcp` endpoint over
HTTP, and writes newline-delimited JSON-RPC responses to stdout. It uses only
the Python standard library (Python 3.8+).

Configuration (environment variables):
  HIVE_URL         Base URL of the Hive, e.g. http://1.2.3.4:3101 or
                   https://hive.example.com. A trailing `/` or a `/mcp`
                   suffix is tolerated.
  HIVE_TOKEN       Personal Bearer token for the Hive MCP endpoint.
  HIVE_TOKEN_FILE  Optional path to a file whose first line is the token;
                   read when HIVE_TOKEN is unset. Default fallback:
                   ~/.config/muteki-hive/token.
  HIVE_TIMEOUT     HTTP timeout in seconds (default: 120).
  HIVE_DEBUG       Set to 1 to log diagnostics to stderr.

stdout carries only the MCP JSON-RPC stream; logs go to stderr (and only when
HIVE_DEBUG=1).
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request

DEFAULT_TIMEOUT = 120.0
PROTOCOL_VERSION = "2024-11-05"
RETRYABLE_STATUSES = {502, 503, 504}
SAFE_RETRY_METHODS = {"initialize", "ping", "tools/list", "resources/list", "prompts/list"}
SAFE_RETRY_TOOLS = {
    "hive_list_challenges",
    "hive_context",
    "hive_query",
    "hive_list_intents",
    "hive_list_attachments",
    "hive_read_artifact",
    "hive_whoami",
}

# Session id returned by the Hive on initialize (Mcp-Session-Id header).
_SESSION_ID = None

HELP_TEXT = """\
Muteki Hive stdio MCP shim

Usage:
  python hive_mcp.py            Run the stdio MCP server (reads stdin, writes stdout)
  python hive_mcp.py --test     Check connectivity: initialize + tools/list
  python hive_mcp.py --help     Show this help

Environment:
  HIVE_URL          Hive base URL, e.g. https://hive.example.com
                    (a trailing "/" or "/mcp" suffix is accepted)
  HIVE_TOKEN        Personal Bearer token (or use HIVE_TOKEN_FILE, or
                    ~/.config/muteki-hive/token with the token on line 1)
  HIVE_TOKEN_FILE   Optional file containing the token on its first line
  HIVE_TIMEOUT      HTTP timeout in seconds (default: 120)
  HIVE_DEBUG        Set to 1 to log diagnostics to stderr

Claude Code (via CLI):
  claude mcp add hive \\
    -e HIVE_URL=https://hive.example.com \\
    -e HIVE_TOKEN=<token> \\
    -- python3 /path/to/tools/hive-mcp/hive_mcp.py

Codex (~/.codex/config.toml):
  [mcp_servers.hive]
  command = "python3"
  args = ["/path/to/tools/hive-mcp/hive_mcp.py"]
  env = { HIVE_URL = "https://hive.example.com", HIVE_TOKEN = "<token>" }

DeepSeek Harness (mcp-studio JSON):
  Streamable HTTP (no shim needed):
    {
      "name": "hive",
      "transport": "streamable-http",
      "url": "https://hive.example.com/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  Stdio via this shim:
    {
      "name": "hive",
      "transport": "stdio",
      "command": "python",
      "argsLine": "/path/to/tools/hive-mcp/hive_mcp.py",
      "env": { "HIVE_URL": "https://hive.example.com", "HIVE_TOKEN": "<token>" }
    }
"""


class _HiveError(Exception):
    """A transport or HTTP failure talking to the Hive."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


def _debug(message: str) -> None:
    if os.environ.get("HIVE_DEBUG", "").strip() == "1":
        print("[hive-mcp] " + message, file=sys.stderr)


def _timeout() -> float:
    raw = os.environ.get("HIVE_TIMEOUT", "").strip()
    if not raw:
        return DEFAULT_TIMEOUT
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_TIMEOUT
    return value if value > 0 else DEFAULT_TIMEOUT


def _hive_url() -> str:
    """Return the base URL without a trailing slash or /mcp suffix."""
    raw = os.environ.get("HIVE_URL", "").strip()
    if not raw:
        return ""
    base = raw.rstrip("/")
    if base.endswith("/mcp"):
        base = base[:-4]
    return base.rstrip("/")


def _read_token() -> str:
    """Resolve the Bearer token from env, HIVE_TOKEN_FILE, or the default file."""
    token = os.environ.get("HIVE_TOKEN", "").strip()
    if token:
        return token
    candidates = []
    token_file = os.environ.get("HIVE_TOKEN_FILE", "").strip()
    if token_file:
        candidates.append(os.path.expanduser(token_file))
    candidates.append(os.path.expanduser("~/.config/muteki-hive/token"))
    for path in candidates:
        try:
            with open(path, "r", encoding="utf-8") as handle:
                line = handle.readline().strip()
        except (OSError, UnicodeError):
            continue
        if line:
            return line
    return ""


def _missing_token_message() -> str:
    return (
        "HIVE_TOKEN is not configured. Set HIVE_TOKEN in the environment, "
        "or put the token on the first line of HIVE_TOKEN_FILE or "
        "~/.config/muteki-hive/token. Example: "
        "claude mcp add hive -e HIVE_URL=https://hive.example.com "
        "-e HIVE_TOKEN=<token> -- python3 /path/to/hive_mcp.py"
    )


def _parse_sse(text: str) -> list:
    """Parse an SSE body into a list of JSON-decoded `data:` payloads."""
    messages = []
    data_lines = []

    def flush() -> None:
        if not data_lines:
            return
        payload = "\n".join(data_lines)
        data_lines.clear()
        try:
            messages.append(json.loads(payload))
        except ValueError:
            _debug("ignoring non-JSON SSE data: " + payload[:200])

    for line in text.splitlines():
        if line == "":
            flush()
        elif line.startswith(":"):
            continue
        elif line.startswith("data:"):
            value = line[5:]
            if value.startswith(" "):
                value = value[1:]
            data_lines.append(value)
    flush()
    return messages


def _is_retryable_message(payload) -> bool:
    if not isinstance(payload, dict):
        return False
    method = payload.get("method")
    if method in SAFE_RETRY_METHODS:
        return True
    if method == "tools/call":
        params = payload.get("params") or {}
        if isinstance(params, dict) and params.get("name") in SAFE_RETRY_TOOLS:
            return True
    return False


def _http_post(payload, token: str):
    """POST one JSON-RPC message to {base}/mcp.

    Returns (messages, status): a list of decoded JSON-RPC response messages
    (empty for HTTP 202 with no body). Raises _HiveError on transport, HTTP,
    or decode failures. Updates the module-level MCP session id when present.
    Safe read/handshake requests retry transient 502/503/504/network errors.
    """
    global _SESSION_ID
    base = _hive_url()
    if not base:
        raise _HiveError("HIVE_URL is not configured")
    endpoint = base + "/mcp"
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    max_attempts = 3 if _is_retryable_message(payload) else 1
    raw = b""
    status = 0
    content_type = ""
    for attempt in range(max_attempts):
        headers = {
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if _SESSION_ID:
            headers["Mcp-Session-Id"] = _SESSION_ID
        request = urllib.request.Request(endpoint, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=_timeout()) as response:
                status = response.status
                content_type = response.headers.get("Content-Type", "") or ""
                session_id = response.headers.get("Mcp-Session-Id")
                if session_id:
                    _SESSION_ID = session_id.strip()
                raw = response.read()
            break
        except urllib.error.HTTPError as exc:
            if exc.code in RETRYABLE_STATUSES and attempt + 1 < max_attempts:
                time.sleep(0.5 * (2 ** attempt))
                continue
            snippet = ""
            try:
                snippet = exc.read().decode("utf-8", "replace")
            except Exception:
                snippet = ""
            snippet = " ".join(snippet.split())[:300]
            message = "Hive HTTP %s" % exc.code
            if snippet:
                message += ": " + snippet
            raise _HiveError(message)
        except urllib.error.URLError as exc:
            if attempt + 1 < max_attempts:
                time.sleep(0.5 * (2 ** attempt))
                continue
            raise _HiveError("Hive connection failed: %s" % (exc.reason,))
        except OSError as exc:
            if attempt + 1 < max_attempts:
                time.sleep(0.5 * (2 ** attempt))
                continue
            raise _HiveError("Hive connection failed: %s" % (exc,))
    text = raw.decode("utf-8", "replace")
    _debug("POST %s -> HTTP %s %s (%d bytes)" % (endpoint, status, content_type, len(raw)))
    if not text.strip():
        return [], status
    if "text/event-stream" in content_type.lower():
        return _parse_sse(text), status
    try:
        parsed = json.loads(text)
    except ValueError as exc:
        raise _HiveError("Hive returned invalid JSON: %s" % exc)
    if isinstance(parsed, list):
        return parsed, status
    return [parsed], status


def _select_response(messages: list, request_id):
    """Pick the response matching request_id, else the last message."""
    for message in messages:
        if isinstance(message, dict) and message.get("id") == request_id:
            return message
    for message in reversed(messages):
        if isinstance(message, dict):
            return message
    return None


def _error_response(request_id, message: str, code: int = -32000) -> dict:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": {"code": code, "message": message},
    }


def _write(message) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _handle_message(message, token: str):
    """Process one incoming JSON-RPC message; returns a response or None."""
    if isinstance(message, list):
        # Incoming JSON-RPC batch: answer each request individually.
        responses = []
        for item in message:
            response = _handle_message(item, token)
            if response is not None:
                responses.append(response)
        return responses or None
    if not isinstance(message, dict):
        return _error_response(None, "invalid JSON-RPC message", -32600)
    is_request = "id" in message
    request_id = message.get("id")
    if not token:
        if not is_request:
            return None
        return _error_response(request_id, _missing_token_message())
    try:
        messages, status = _http_post(message, token)
    except _HiveError as exc:
        if not is_request:
            _debug("notification failed (ignored): " + exc.message)
            return None
        return _error_response(request_id, exc.message)
    if not is_request:
        return None
    if not messages:
        return _error_response(request_id, "Hive HTTP %s: empty response" % status)
    response = _select_response(messages, request_id)
    if response is None:
        return _error_response(request_id, "Hive returned no JSON-RPC response")
    return response


def run_stdio() -> None:
    """Bridge stdin/stdout newline-delimited JSON-RPC to the Hive."""
    token = _read_token()
    if not token:
        _debug("HIVE_TOKEN not found; requests will return JSON-RPC errors")
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except ValueError as exc:
                _debug("invalid JSON on stdin: %s" % exc)
                _write(_error_response(None, "Parse error: %s" % exc, -32700))
                continue
            response = _handle_message(message, token)
            if response is not None:
                _write(response)
    except BrokenPipeError:
        return
    except KeyboardInterrupt:
        return


def _selftest() -> int:
    """Run initialize + tools/list against HIVE_URL/HIVE_TOKEN."""
    token = _read_token()
    if not token:
        print("ERROR: " + _missing_token_message(), file=sys.stderr)
        return 1
    base = _hive_url()
    if not base:
        print("ERROR: HIVE_URL is not configured (e.g. https://hive.example.com)",
              file=sys.stderr)
        return 1
    print("Hive: %s/mcp" % base, file=sys.stderr)
    try:
        init_messages, status = _http_post({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "hive-mcp-test", "version": "1.0.0"},
            },
        }, token)
    except _HiveError as exc:
        print("ERROR: initialize failed: %s" % exc.message, file=sys.stderr)
        return 1
    init_response = _select_response(init_messages, 1)
    if init_response is None:
        print("ERROR: initialize returned no response (HTTP %s)" % status,
              file=sys.stderr)
        return 1
    if init_response.get("error"):
        print("ERROR: initialize rejected: " +
              json.dumps(init_response["error"], ensure_ascii=False), file=sys.stderr)
        return 1
    # Best-effort initialized notification so the server opens the session.
    try:
        _http_post({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {},
        }, token)
    except _HiveError as exc:
        _debug("notifications/initialized failed (ignored): " + exc.message)
    try:
        list_messages, status = _http_post({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {},
        }, token)
    except _HiveError as exc:
        print("ERROR: tools/list failed: %s" % exc.message, file=sys.stderr)
        return 1
    list_response = _select_response(list_messages, 2)
    if list_response is None:
        print("ERROR: tools/list returned no response (HTTP %s)" % status,
              file=sys.stderr)
        return 1
    if list_response.get("error"):
        print("ERROR: tools/list rejected: " +
              json.dumps(list_response["error"], ensure_ascii=False), file=sys.stderr)
        return 1
    result = list_response.get("result") or {}
    tools = result.get("tools") if isinstance(result, dict) else []
    names = []
    for tool in tools or []:
        if isinstance(tool, dict) and tool.get("name"):
            names.append(str(tool["name"]))
    init_result = init_response.get("result") or {}
    server = ""
    if isinstance(init_result, dict):
        server = str((init_result.get("serverInfo") or {}).get("name") or "")
    if server:
        print("Connected to %s (%d tools)" % (server, len(names)))
    else:
        print("Connected (%d tools)" % len(names))
    for name in names:
        print(name)
    return 0


def main() -> None:
    args = sys.argv[1:]
    if any(arg in ("--help", "-h") for arg in args):
        print(HELP_TEXT)
        return
    if "--test" in args:
        sys.exit(_selftest())
    if args:
        print("hive_mcp.py: unknown argument(s): %s" % " ".join(args), file=sys.stderr)
        print("Run `python hive_mcp.py --help` for usage.", file=sys.stderr)
        sys.exit(2)
    run_stdio()


if __name__ == "__main__":
    main()
