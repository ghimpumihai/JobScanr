"""Guards for server-side fetches of URLs that originate in untrusted third-party data.

Job URLs and pagination links come from ATS responses. Before the backend requests one it must be http(s),
carry no credentials, and not name loopback / private / link-local / metadata addresses. Static checks only (no DNS).
"""

import ipaddress
from urllib.parse import urlsplit

BLOCKED_HOST_SUFFIXES = (".local", ".localhost", ".internal", ".lan", ".home.arpa")


class UnsafeUrlError(ValueError):
    """The URL (or a redirect target) is not a public http(s) URL."""


def _is_global_ip(value: str) -> bool:
    try:
        return ipaddress.ip_address(value.split("%", 1)[0]).is_global
    except ValueError:
        return False


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.split("%", 1)[0])
        return True
    except ValueError:
        return False


def check_url_syntax(url: str, *, require_https: bool = False) -> str:
    """Return the hostname if the URL is a plausible public http(s) URL, else raise UnsafeUrlError.

    Purely static (no DNS): rejects other schemes, credentials, localhost-style names and non-global IP literals.
    """
    try:
        parts = urlsplit(url.strip())
        host = (parts.hostname or "").lower().rstrip(".")
    except ValueError as exc:
        raise UnsafeUrlError(f"unparseable URL: {exc}") from exc
    allowed = ("https",) if require_https else ("http", "https")
    if parts.scheme not in allowed:
        raise UnsafeUrlError(f"scheme {parts.scheme!r} not allowed")
    if not host or parts.username is not None or parts.password is not None:
        raise UnsafeUrlError("missing host or embedded credentials")
    if host == "localhost" or host.endswith(BLOCKED_HOST_SUFFIXES):
        raise UnsafeUrlError("local host name not allowed")
    if _is_ip_literal(host) and not _is_global_ip(host):
        raise UnsafeUrlError("non-public IP address not allowed")
    return host
