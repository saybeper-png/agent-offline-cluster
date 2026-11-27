#!/usr/bin/env python3
"""
Minimal zero-dependency HTTP/CONNECT allowlist proxy for the --internal Docker sandbox network.
Runs inside a dedicated gateway container (aoc-net-proxy) attached to both:
  1) aoc-sandbox-net (--internal, zero direct outbound route)
  2) default bridge (outbound internet)
Enforces:
  - Proxy-Authorization Bearer/Basic token
  - Allowed ports 80 and 443 only
  - Exact or subdomain match against ALLOWED_DOMAINS
  - DNS resolution check blocking ALL non-global IPs (loopback, LAN, link-local, metadata, multicast)
"""
import asyncio
import base64
import ipaddress
import os
import socket
import sys
from urllib.parse import urlsplit

ALLOWED_PORTS = {80, 443}
LISTEN_HOST = os.environ.get("PROXY_HOST", "0.0.0.0")
LISTEN_PORT = int(os.environ.get("PROXY_PORT", "8888"))
PROXY_TOKEN = os.environ.get("PROXY_TOKEN", "").strip()
ALLOWED_DOMAINS = [
    d.strip().lower().lstrip(".")
    for d in os.environ.get("ALLOWED_DOMAINS", "").split(",")
    if d.strip()
]


def is_domain_allowed(host: str, allowed_domains=None) -> bool:
    domains = ALLOWED_DOMAINS if allowed_domains is None else allowed_domains
    if not host or not domains:
        return False
    clean = host.strip().lower().rstrip(".")
    # Reject raw IP literals directly
    try:
        ipaddress.ip_address(clean.strip("[]"))
        return False
    except ValueError:
        pass
    for dom in domains:
        if clean == dom or clean.endswith("." + dom):
            return True
    return False


def is_public_ip(ip_str: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip_str)
        return addr.is_global and not (
            addr.is_private
            or addr.is_loopback
            or addr.is_link_local
            or addr.is_multicast
            or addr.is_reserved
            or addr.is_unspecified
        )
    except ValueError:
        return False


def resolve_public_ip(host: str, port: int) -> str:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not infos:
        raise ValueError("DNS returned no addresses")
    chosen = None
    for family, _stype, _proto, _canon, sockaddr in infos:
        ip = sockaddr[0]
        if not is_public_ip(ip):
            raise PermissionError(f"Blocked non-public IP {ip} for host {host}")
        if chosen is None and family == socket.AF_INET:
            chosen = ip
    return chosen or infos[0][4][0]


def check_proxy_auth(headers: dict) -> bool:
    if not PROXY_TOKEN:
        return True
    raw = headers.get("proxy-authorization", "")
    if not raw.lower().startswith("basic "):
        return False
    try:
        decoded = base64.b64decode(raw[6:].strip()).decode("utf-8", errors="ignore")
        _, _, pwd = decoded.partition(":")
        return pwd == PROXY_TOKEN
    except Exception:
        return False


async def pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    try:
        while True:
            data = await reader.read(32768)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def send_error(writer: asyncio.StreamWriter, status: str, body: str):
    payload = body.encode("utf-8")
    resp = (
        f"HTTP/1.1 {status}\r\n"
        f"Content-Type: text/plain; charset=utf-8\r\n"
        f"Content-Length: {len(payload)}\r\n"
        f"Connection: close\r\n\r\n"
    ).encode("ascii") + payload
    writer.write(resp)
    await writer.drain()


async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    try:
        raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10)
    except Exception:
        writer.close()
        return

    try:
        head_text = raw_head.decode("iso-8859-1")
        lines = head_text.split("\r\n")
        request_line = lines[0]
        parts = request_line.split(" ", 2)
        if len(parts) < 3:
            await send_error(writer, "400 Bad Request", "Malformed HTTP request")
            return
        method, target, version = parts

        headers = {}
        raw_headers = []
        for line in lines[1:]:
            if not line or ":" not in line:
                continue
            k, v = line.split(":", 1)
            kl = k.strip().lower()
            headers[kl] = v.strip()
            if kl not in ("proxy-authorization", "proxy-connection"):
                raw_headers.append(line)

        if not check_proxy_auth(headers):
            await send_error(writer, "407 Proxy Authentication Required", "Invalid proxy token")
            return

        if method.upper() == "CONNECT":
            host, _, port_str = target.rpartition(":")
            port = int(port_str) if port_str.isdigit() else 443
            if port not in ALLOWED_PORTS:
                await send_error(writer, "403 Forbidden", f"Port {port} not allowed")
                return
            if not is_domain_allowed(host):
                await send_error(writer, "403 Forbidden", f"Domain '{host}' is not in allowlist")
                return
            try:
                ip = resolve_public_ip(host, port)
            except Exception as err:
                await send_error(writer, "403 Forbidden", str(err))
                return

            remote_reader, remote_writer = await asyncio.wait_for(
                asyncio.open_connection(ip, port), timeout=12
            )
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()
            await asyncio.gather(pipe(reader, remote_writer), pipe(remote_reader, writer))
        else:
            parsed = urlsplit(target)
            host = parsed.hostname or ""
            port = parsed.port or (443 if parsed.scheme == "https" else 80)
            if port not in ALLOWED_PORTS:
                await send_error(writer, "403 Forbidden", f"Port {port} not allowed")
                return
            if not is_domain_allowed(host):
                await send_error(writer, "403 Forbidden", f"Domain '{host}' is not in allowlist")
                return
            try:
                ip = resolve_public_ip(host, port)
            except Exception as err:
                await send_error(writer, "403 Forbidden", str(err))
                return

            path = parsed.path or "/"
            if parsed.query:
                path += "?" + parsed.query
            remote_reader, remote_writer = await asyncio.wait_for(
                asyncio.open_connection(ip, port), timeout=12
            )
            req = f"{method} {path} {version}\r\n" + "\r\n".join(raw_headers) + "\r\nConnection: close\r\n\r\n"
            remote_writer.write(req.encode("iso-8859-1"))
            await remote_writer.drain()
            await asyncio.gather(pipe(reader, remote_writer), pipe(remote_reader, writer))
    except Exception as err:
        try:
            await send_error(writer, "502 Bad Gateway", f"Proxy error: {err}")
        except Exception:
            pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def main():
    server = await asyncio.start_server(handle_client, LISTEN_HOST, LISTEN_PORT)
    print(f"[SandboxProxy] Listening on {LISTEN_HOST}:{LISTEN_PORT} (domains={len(ALLOWED_DOMAINS)})", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
