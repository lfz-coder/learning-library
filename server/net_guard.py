"""Centralized SSRF protection: URL scheme/DNS validation, per-hop redirect checks, and IP pinning."""
from __future__ import annotations

import asyncio
import http.client
import ipaddress
import os
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

MAX_REDIRECTS = 10
REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})

_CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")
_THIS_NET = ipaddress.ip_network("0.0.0.0/8")
_BENCHMARK_NET = ipaddress.ip_network("198.18.0.0/15")

# Explicit IPv6 special/transition ranges for consistent protection across Python versions.
_NAT64_WELL_KNOWN_NET = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL_NET = ipaddress.ip_network("64:ff9b:1::/48")
_IPV4_MAPPED_NET = ipaddress.ip_network("::ffff:0:0/96")
_IPV4_COMPAT_NET = ipaddress.ip_network("::/96")

_BLOCKED_HOSTNAMES = frozenset({"localhost", "ip6-localhost", "ip6-loopback"})
_BLOCKED_SUFFIXES = (".localhost", ".local", ".internal", ".home.arpa")
_ALLOWED_PROXY_SCHEMES = frozenset({"http", "https", "socks5", "socks5h"})
_NUMERIC_IPV4_PART_RE = re.compile(r"^(?:0x[0-9a-f]+|\d+)$", re.IGNORECASE)


class UnsafeUrlError(ValueError):
    """Raised when an outbound URL resolves to a blocked scheme or private/internal network."""


def allow_private_fetch() -> bool:
    """Return True only when private/loopback fetches are explicitly opted in (e.g., local unit tests)."""
    return (os.environ.get("LEARNING_ALLOW_PRIVATE_FETCH") or "").strip().lower() in (
        "1",
        "true",
        "yes",
    )


def _is_noncanonical_numeric_ipv4(host: str) -> bool:
    """Detect non-canonical numeric IPv4 notations (octal 0177.0.0.1, hex 0x7f..., integer 2130706433, shorthand 127.1)."""
    if not host or ":" in host:
        return False
    parts = host.split(".")
    if not (1 <= len(parts) <= 4):
        return False
    return all(bool(_NUMERIC_IPV4_PART_RE.fullmatch(part)) for part in parts)


def is_ip_blocked(ip: ipaddress.IPv4Address | ipaddress.IPv6Address | str) -> bool:
    """Return True if an IPv4/IPv6 address belongs to loopback, private, link-local, multicast, or reserved space."""
    addr = ipaddress.ip_address(ip) if isinstance(ip, str) else ip
    if isinstance(addr, ipaddress.IPv6Address):
        if addr.ipv4_mapped is not None:
            return is_ip_blocked(addr.ipv4_mapped)
        if addr.sixtofour is not None or addr.teredo is not None:
            return True
        if (
            addr in _NAT64_WELL_KNOWN_NET
            or addr in _NAT64_LOCAL_NET
            or addr in _IPV4_MAPPED_NET
            or addr in _IPV4_COMPAT_NET
        ):
            return True
    if (
        addr.is_loopback
        or addr.is_private
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    ):
        return True
    if isinstance(addr, ipaddress.IPv4Address):
        if addr in _CGNAT_NET or addr in _THIS_NET or addr in _BENCHMARK_NET:
            return True
    return False


def validate_proxy_url(proxy: str | None) -> str:
    """Validate optional outbound proxy URL (restricting to http/https/socks5/socks5h and safe syntax)."""
    cleaned = (proxy or "").strip()
    if not cleaned:
        return ""
    if any(ch in cleaned for ch in ("\r", "\n", "\x00")) or any(ch.isspace() for ch in cleaned):
        raise UnsafeUrlError("代理地址包含非法空白或控制字符")
    parsed = urllib.parse.urlsplit(cleaned)
    scheme = (parsed.scheme or "").lower()
    if scheme not in _ALLOWED_PROXY_SCHEMES:
        raise UnsafeUrlError(
            f"代理地址仅支持 http / https / socks5 / socks5h 协议，已拒绝：{scheme or '未知'}"
        )
    if not parsed.hostname:
        raise UnsafeUrlError("代理地址缺少有效主机名")
    try:
        port = parsed.port
    except ValueError as exc:
        raise UnsafeUrlError("代理地址端口无效") from exc
    if port == 0:
        raise UnsafeUrlError("代理地址端口无效")
    return cleaned


def resolve_and_validate_host(
    hostname: str,
    port: int | None = None,
    *,
    allow_private: bool | None = None,
) -> list[str]:
    """Resolve hostname via DNS and verify every resolved IP is public (unless allow_private is True)."""
    host = (hostname or "").strip().lower().strip("[]").rstrip(".")
    if not host:
        raise UnsafeUrlError("目标地址缺少有效主机名")

    allow = allow_private_fetch() if allow_private is None else bool(allow_private)

    if not allow:
        if host in _BLOCKED_HOSTNAMES or host.endswith(_BLOCKED_SUFFIXES):
            raise UnsafeUrlError(f"出于安全限制，禁止访问本地或内网域名：{hostname}")

    # Canonical literal IP check
    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if not allow and is_ip_blocked(ip_obj):
            raise UnsafeUrlError(f"出于安全限制，禁止访问回环、内网或保留地址：{hostname}")
        return [str(ip_obj)]

    # Reject non-canonical numeric IPv4 notations (octal 0177.0.0.1, hex 0x7f..., integer 2130706433, shorthand 127.1)
    # BEFORE DNS resolution to defeat libc/libcurl parser discrepancies on macOS/Linux.
    if _is_noncanonical_numeric_ipv4(host):
        raise UnsafeUrlError(f"出于安全限制，禁止访问非规范数字 IP 地址：{hostname}")

    # DNS resolution check (validates EVERY returned IP to defeat dual-record rebinding)
    try:
        infos = socket.getaddrinfo(host, port or None, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise UnsafeUrlError(f"无法解析目标域名：{hostname}") from exc

    ips: list[str] = []
    seen: set[str] = set()
    for _family, _socktype, _proto, _canonname, sockaddr in infos:
        if not sockaddr:
            continue
        raw_ip = str(sockaddr[0]).split("%", 1)[0]
        if raw_ip in seen:
            continue
        seen.add(raw_ip)
        try:
            parsed_ip = ipaddress.ip_address(raw_ip)
        except ValueError:
            continue
        if not allow and is_ip_blocked(parsed_ip):
            raise UnsafeUrlError(f"出于安全限制，目标域名 {hostname} 解析到受限地址（{raw_ip}）")
        ips.append(str(parsed_ip))

    if not ips:
        raise UnsafeUrlError(f"无法解析目标域名：{hostname}")
    return ips


def validate_url(
    url: str,
    *,
    allow_private: bool | None = None,
) -> tuple[str, list[str]]:
    """Validate URL scheme (http/https only) and resolved host IPs. Returns ``(clean_url, ips)``."""
    cleaned = (url or "").strip()
    if any(ch in cleaned for ch in ("\r", "\n", "\x00")):
        raise UnsafeUrlError("目标地址包含非法控制字符")
    parsed = urllib.parse.urlsplit(cleaned)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise UnsafeUrlError(f"仅允许访问 http:// 或 https:// 地址，已拒绝协议：{scheme or '未知'}")
    if not parsed.hostname:
        raise UnsafeUrlError("请输入有效的 http:// 或 https:// 网址")
    try:
        port = parsed.port
    except ValueError as exc:
        raise UnsafeUrlError("目标地址端口无效") from exc
    if port == 0:
        raise UnsafeUrlError("目标地址端口无效")
    effective_port = port or (443 if scheme == "https" else 80)
    ips = resolve_and_validate_host(parsed.hostname, effective_port, allow_private=allow_private)
    return cleaned, ips


def validate_redirect_target(
    current_url: str,
    location: str,
    *,
    allow_private: bool | None = None,
) -> tuple[str, list[str]]:
    """Resolve a redirect Location header against current_url and validate the hop target."""
    raw = (location or "").strip()
    if not raw:
        raise UnsafeUrlError("重定向响应缺少目标地址")
    next_url = urllib.parse.urljoin(current_url, raw)
    return validate_url(next_url, allow_private=allow_private)


def is_same_origin(url_a: str, url_b: str) -> bool:
    a = urllib.parse.urlsplit(url_a)
    b = urllib.parse.urlsplit(url_b)
    port_a = a.port or (443 if a.scheme.lower() == "https" else 80)
    port_b = b.port or (443 if b.scheme.lower() == "https" else 80)
    return (
        a.scheme.lower() == b.scheme.lower()
        and (a.hostname or "").lower() == (b.hostname or "").lower()
        and port_a == port_b
    )


def _normalize_host(hostname: str | None) -> str:
    return (hostname or "").strip().lower().strip("[]").rstrip(".")


def _connect_pinned_ips(
    host: str,
    port: int,
    timeout: float | None,
    source_address: Any,
    *,
    allow_private: bool | None,
    pinned_ips: tuple[str, ...] | None = None,
    pinned_host: str | None = None,
) -> socket.socket:
    if pinned_ips and pinned_host and _normalize_host(host) == pinned_host:
        ips = list(pinned_ips)
    else:
        ips = resolve_and_validate_host(host, port, allow_private=allow_private)
    last_exc: OSError | None = None
    for ip in ips:
        try:
            return socket.create_connection((ip, port), timeout, source_address)
        except OSError as exc:
            last_exc = exc
    if last_exc is not None:
        raise last_exc
    raise UnsafeUrlError(f"无法连接到目标主机：{host}")


class _SafePinnedHTTPConnection(http.client.HTTPConnection):
    _allow_private: bool | None = None
    _pinned_ips: tuple[str, ...] | None = None
    _pinned_host: str | None = None

    def connect(self) -> None:
        self.sock = _connect_pinned_ips(
            self.host,
            self.port,
            self.timeout,
            self.source_address,
            allow_private=self._allow_private,
            pinned_ips=self._pinned_ips,
            pinned_host=self._pinned_host,
        )
        if self._tunnel_host:
            self._tunnel()


class _SafePinnedHTTPSConnection(http.client.HTTPSConnection):
    _allow_private: bool | None = None
    _pinned_ips: tuple[str, ...] | None = None
    _pinned_host: str | None = None

    def connect(self) -> None:
        raw_sock = _connect_pinned_ips(
            self.host,
            self.port,
            self.timeout,
            self.source_address,
            allow_private=self._allow_private,
            pinned_ips=self._pinned_ips,
            pinned_host=self._pinned_host,
        )
        if self._tunnel_host:
            self.sock = raw_sock
            self._tunnel()
            server_hostname = self._tunnel_host
        else:
            server_hostname = self.host
        self.sock = self._context.wrap_socket(raw_sock, server_hostname=server_hostname)


class _SafeHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, *, allow_private: bool | None = None):
        super().__init__()
        self._allow_private = allow_private

    def http_open(self, req: urllib.request.Request):
        _, resolved_ips = validate_url(req.full_url, allow_private=self._allow_private)
        allow = self._allow_private
        host_key = _normalize_host(urllib.parse.urlsplit(req.full_url).hostname)
        pinned = tuple(resolved_ips)

        class _BoundHTTPConn(_SafePinnedHTTPConnection):
            _allow_private = allow
            _pinned_ips = pinned
            _pinned_host = host_key

        return self.do_open(_BoundHTTPConn, req)


class _SafeHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, *, context=None, allow_private: bool | None = None):
        super().__init__(context=context)
        self._allow_private = allow_private

    def https_open(self, req: urllib.request.Request):
        _, resolved_ips = validate_url(req.full_url, allow_private=self._allow_private)
        allow = self._allow_private
        host_key = _normalize_host(urllib.parse.urlsplit(req.full_url).hostname)
        pinned = tuple(resolved_ips)

        class _BoundHTTPSConn(_SafePinnedHTTPSConnection):
            _allow_private = allow
            _pinned_ips = pinned
            _pinned_host = host_key

        return self.do_open(_BoundHTTPSConn, req, context=self._context)


class _SafeUnknownHandler(urllib.request.UnknownHandler):
    """Reject any non-http/https URL scheme with UnsafeUrlError (blocks file://, data:, ftp://, etc.)."""

    def unknown_open(self, req: urllib.request.Request):
        scheme = (getattr(req, "type", "") or "").lower()
        raise UnsafeUrlError(f"仅允许访问 http:// 或 https:// 地址，已拒绝协议：{scheme or '未知'}")


class SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Validate every 3xx redirect hop against SSRF rules and strip cross-origin credentials."""

    max_redirections = MAX_REDIRECTS

    def __init__(self, *, allow_private: bool | None = None):
        super().__init__()
        self._allow_private = allow_private

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved, _ = validate_redirect_target(
            req.full_url, newurl, allow_private=self._allow_private
        )
        new_req = super().redirect_request(req, fp, code, msg, headers, resolved)
        if new_req is not None and not is_same_origin(req.full_url, resolved):
            for sensitive in ("Authorization", "Cookie", "Proxy-Authorization"):
                new_req.headers.pop(sensitive, None)
                new_req.unredirected_hdrs.pop(sensitive, None)
        return new_req


class _ProxyValidatingHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, *, allow_private: bool | None = None):
        super().__init__()
        self._allow_private = allow_private

    def http_open(self, req: urllib.request.Request):
        validate_url(req.full_url, allow_private=self._allow_private)
        return super().http_open(req)


class _ProxyValidatingHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, *, context=None, allow_private: bool | None = None):
        super().__init__(context=context)
        self._allow_private = allow_private

    def https_open(self, req: urllib.request.Request):
        validate_url(req.full_url, allow_private=self._allow_private)
        return super().https_open(req)


def build_safe_opener(
    proxy: str = "",
    *,
    context=None,
    allow_private: bool | None = None,
) -> urllib.request.OpenerDirector:
    """Create a manually assembled urllib OpenerDirector without FileHandler/DataHandler/FTPHandler/ambient ProxyHandler."""
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    opener = urllib.request.OpenerDirector()
    opener.add_handler(SafeRedirectHandler(allow_private=allow_private))
    opener.add_handler(urllib.request.HTTPDefaultErrorHandler())
    opener.add_handler(urllib.request.HTTPErrorProcessor())
    opener.add_handler(_SafeUnknownHandler())
    if clean_proxy:
        opener.add_handler(urllib.request.ProxyHandler({"http": clean_proxy, "https": clean_proxy}))
        opener.add_handler(_ProxyValidatingHTTPHandler(allow_private=allow_private))
        opener.add_handler(_ProxyValidatingHTTPSHandler(context=context, allow_private=allow_private))
    else:
        opener.add_handler(_SafeHTTPHandler(allow_private=allow_private))
        opener.add_handler(_SafeHTTPSHandler(context=context, allow_private=allow_private))
    return opener


def make_aiohttp_resolver(*, allow_private: bool | None = None):
    """Return an aiohttp AbstractResolver that blocks private/reserved IPs and pins validated results."""
    import aiohttp.abc

    class _SafeAiohttpResolver(aiohttp.abc.AbstractResolver):
        async def resolve(
            self,
            host: str,
            port: int = 0,
            family: socket.AddressFamily = socket.AF_UNSPEC,
        ) -> list[dict[str, Any]]:
            loop = asyncio.get_running_loop()
            ips = await loop.run_in_executor(
                None,
                lambda: resolve_and_validate_host(host, port or None, allow_private=allow_private),
            )
            results: list[dict[str, Any]] = []
            for ip_str in ips:
                ip_obj = ipaddress.ip_address(ip_str)
                ip_family = socket.AF_INET6 if isinstance(ip_obj, ipaddress.IPv6Address) else socket.AF_INET
                if family not in (socket.AF_UNSPEC, 0) and ip_family != family:
                    continue
                results.append(
                    {
                        "hostname": host,
                        "host": ip_str,
                        "port": port,
                        "family": ip_family,
                        "proto": 0,
                        "flags": socket.AI_NUMERICHOST,
                    }
                )
            if not results:
                raise UnsafeUrlError(f"无法为目标域名 {host} 解析出允许的地址族")
            return results

        async def close(self) -> None:
            return None

    return _SafeAiohttpResolver()
