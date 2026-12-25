"""Shared validation, query-bound and privacy-safe diagnostic helpers."""

from collections.abc import Callable
import ipaddress
import logging
import math
from pathlib import Path
import re
import socket
import traceback
from typing import Any
from urllib.parse import SplitResult, urlsplit

LOGGER = logging.getLogger('llm_usage')
_PRIVATE_HOST_SUFFIXES = ('.localhost', '.local', '.internal', '.home.arpa')


def is_finite_number(value: Any) -> bool:
    """Finite int/float, excluding bool."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def is_nonnegative_int(value: Any, *, limit: int = 2**63 - 1) -> bool:
    """Exact int in [0, limit], excluding bool."""
    return type(value) is int and 0 <= value <= limit


def prefix_bounds(prefix: str) -> tuple[str, str]:
    """(lo, hi) for an indexed SQLite range scan `col >= lo AND col < hi`."""
    return prefix, prefix[:-1] + chr(ord(prefix[-1]) + 1)


def is_public_ip(value: str | ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """True only for globally routable IP addresses (never loopback, private, link-local or CGNAT)."""
    ip = ipaddress.ip_address(value) if isinstance(value, str) else value
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return (
        ip.is_global
        and not ip.is_private
        and not ip.is_loopback
        and not ip.is_link_local
        and not ip.is_multicast
        and not ip.is_reserved
        and not ip.is_unspecified
    )


def validate_https_url(
    value: Any,
    *,
    reject_private: bool = False,
    error_message: str = '유효한 HTTPS 주소가 아닙니다.',
    splitter: Callable[[str], SplitResult] = urlsplit,
) -> SplitResult:
    """Parse an HTTPS URL without credentials; optionally reject non-public hosts."""
    try:
        if (
            not isinstance(value, str)
            or not value
            or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in value)
            or '\\' in value
        ):
            raise ValueError
        parts = splitter(value)
        if parts.scheme != 'https' or not parts.netloc or any(ch in parts.netloc for ch in '@%'):
            raise ValueError
        host = parts.hostname
        if not host or parts.netloc.endswith(':') or (parts.port is not None and not 1 <= parts.port <= 65535):
            raise ValueError
        if ':' in host:
            if not re.fullmatch(r'\[[0-9A-Fa-f:.]+\](?::[0-9]+)?', parts.netloc):
                raise ValueError
            ip = ipaddress.IPv6Address(host)
            if reject_private and not is_public_ip(ip):
                raise ValueError
        else:
            if not re.fullmatch(r'[^:\[\]]+(?::[0-9]+)?', parts.netloc):
                raise ValueError
            ascii_host = host.encode('idna').decode('ascii').removesuffix('.').lower()
            if len(ascii_host) > 253 or not all(
                re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in ascii_host.split('.')
            ):
                raise ValueError
            if reject_private:
                try:
                    parsed_ip = ipaddress.ip_address(ascii_host)
                except ValueError:
                    if ascii_host == 'localhost' or ascii_host.endswith(_PRIVATE_HOST_SUFFIXES):
                        raise ValueError from None
                else:
                    if not is_public_ip(parsed_ip):
                        raise ValueError
        return parts
    except (ValueError, UnicodeError):
        raise ValueError(error_message) from None


def check_public_host(host: str, port: int = 443) -> list[str]:
    """Verify every DNS answer for `host` is a globally routable IP address and return resolved IPs."""
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        if not infos:
            raise ValueError('호스트 주소를 확인할 수 없습니다.') from None
        ips: list[str] = []
        for info in infos:
            addr = str(info[4][0])
            if not is_public_ip(addr):
                raise ValueError('사설 또는 로컬 네트워크 주소에는 알림을 보낼 수 없습니다.') from None
            if addr not in ips:
                ips.append(addr)
        return ips
    else:
        if not is_public_ip(ip):
            raise ValueError('사설 또는 로컬 네트워크 주소에는 알림을 보낼 수 없습니다.')
        return [str(ip)]


def error_kind(exc: BaseException) -> str:
    """The exception type with what tells failures of that type apart, without its message:
    an HTTP status ('HTTPError 429'), a URL error's cause ('URLError(TimeoutError)') or an
    OS error name ('PermissionError(EACCES)'). Messages can carry URLs, paths or secrets."""
    import errno
    import urllib.error

    name = type(exc).__name__
    if isinstance(exc, urllib.error.HTTPError) and isinstance(exc.code, int):
        return f'{name} {exc.code}'
    if isinstance(exc, urllib.error.URLError) and isinstance(exc.reason, BaseException):
        return f'{name}({error_kind(exc.reason)})'
    if isinstance(exc, OSError) and isinstance(exc.errno, int) and exc.errno in errno.errorcode:
        return f'{name}({errno.errorcode[exc.errno]})'
    return name


def log_exception(context: str, exc: BaseException, *, logger: logging.Logger = LOGGER) -> None:
    """Log what failed and where (error_kind and source location) — never the message, URLs or secrets."""
    tb = traceback.extract_tb(exc.__traceback__)
    if tb:
        frame = tb[-1]
        logger.warning('%s failed: %s at %s:%d', context, error_kind(exc), Path(frame.filename).name, frame.lineno)
    else:
        logger.warning('%s failed: %s', context, error_kind(exc))
