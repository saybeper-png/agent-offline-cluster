#!/usr/bin/env python3
"""
Allowlist-прокси для --internal Docker-сети песочницы (aoc-sandbox-net).
Работает в отдельном контейнере-шлюзе (aoc-net-proxy), подключённом к двум сетям:
  1) aoc-sandbox-net (--internal, без прямого исходящего маршрута)
  2) обычный bridge с выходом в интернет

Проверки безопасности (см. SECURITY.md):
  - Proxy-Authorization Bearer/Basic токен
  - разрешены только порты 80 и 443
  - точное или поддоменное совпадение хоста с ALLOWED_DOMAINS
  - DNS-резолв с блокировкой ЛЮБЫХ не-публичных IP (loopback, LAN, link-local, metadata, multicast)

Кэширование (см. SECURITY.md, раздел "Кэш прокси"):
  HTTPS сегодня — почти весь трафик, а CONNECT-туннель непрозрачен: прокси видит только
  зашифрованные байты и не может закэшировать GET-ответ, не вскрывая TLS. Поэтому прокси
  сам терминирует TLS на стороне песочницы (MITM) своим локальным CA (mitmCa.py,
  сгенерированным и живущим только внутри инфраструктуры шлюза — приватный ключ наружу
  не отдаётся), читает HTTP-запрос/ответ в открытом виде, кэширует GET 200 на диск
  (mitmCache.py) и поднимает отдельное TLS-соединение к реальному хосту для кэш-промахов.
  Если MITM выключен (MITM_ENABLED=false) или модуль cryptography недоступен — откат на
  прежнее поведение: слепой побайтовый CONNECT-туннель без какого-либо кэширования.
"""
import asyncio
import base64
import ipaddress
import os
import socket
import ssl
import sys
from urllib.parse import urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mitmCache import DiskResponseCache  # noqa: E402

ALLOWED_PORTS = {80, 443}
LISTEN_HOST = os.environ.get("PROXY_HOST", "0.0.0.0")
LISTEN_PORT = int(os.environ.get("PROXY_PORT", "8888"))
PROXY_TOKEN = os.environ.get("PROXY_TOKEN", "").strip()
ALLOWED_DOMAINS = [
    d.strip().lower().lstrip(".")
    for d in os.environ.get("ALLOWED_DOMAINS", "").split(",")
    if d.strip()
]

CACHE_DIR = os.environ.get("CACHE_DIR", "/cache")
CA_DIR = os.environ.get("CA_DIR", "/ca")
MITM_ENABLED_ENV = os.environ.get("MITM_ENABLED", "true").lower() not in ("0", "false", "no")
CACHE_RESPECT_PRIVATE = os.environ.get("CACHE_RESPECT_PRIVATE", "false").lower() in ("1", "true", "yes")
MAX_RESPONSE_BUFFER_BYTES = int(os.environ.get("CACHE_MAX_ENTRY_BYTES", str(64 * 1024 * 1024)))

cache = DiskResponseCache(CACHE_DIR, respect_private=CACHE_RESPECT_PRIVATE)

mitm_ca = None
MITM_ENABLED = False
if MITM_ENABLED_ENV:
    try:
        from mitmCa import LocalMitmCa
        mitm_ca = LocalMitmCa(CA_DIR)
        MITM_ENABLED = True
    except Exception as err:
        print(f"[SandboxProxy] MITM-кэш отключён (нет cryptography или ошибка CA): {err}", flush=True)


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


# ---------------------------------------------------------------------------
# Разбор HTTP/1.1-сообщений (общий для запросов и ответов, по обе стороны MITM)
# ---------------------------------------------------------------------------

class HttpMessage:
    __slots__ = ("start_line", "headers", "raw_header_lines", "body")

    def __init__(self, start_line, headers, raw_header_lines, body):
        self.start_line = start_line
        self.headers = headers
        self.raw_header_lines = raw_header_lines
        self.body = body


async def read_head(reader: asyncio.StreamReader, timeout: float = 20):
    """Читает стартовую строку + заголовки одного HTTP-сообщения. None при EOF/таймауте."""
    try:
        raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=timeout)
    except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionError):
        return None
    text = raw.decode("iso-8859-1")
    lines = text.split("\r\n")
    start_line = lines[0]
    headers = {}
    raw_header_lines = []
    for line in lines[1:]:
        if not line or ":" not in line:
            continue
        k, v = line.split(":", 1)
        kl = k.strip().lower()
        headers[kl] = v.strip()
        raw_header_lines.append(line)
    return start_line, headers, raw_header_lines


async def read_body(reader: asyncio.StreamReader, headers: dict, allow_read_until_close: bool) -> bytes:
    te = headers.get("transfer-encoding", "").lower()
    if "chunked" in te:
        chunks = []
        total = 0
        while True:
            size_line = await reader.readuntil(b"\r\n")
            size_str = size_line.strip().split(b";")[0]
            try:
                size = int(size_str, 16)
            except ValueError:
                break
            if size == 0:
                await reader.readuntil(b"\r\n")  # завершающий CRLF после последнего чанка
                break
            chunk = await reader.readexactly(size)
            await reader.readexactly(2)  # CRLF после данных чанка
            total += len(chunk)
            if total <= MAX_RESPONSE_BUFFER_BYTES:
                chunks.append(chunk)
        return b"".join(chunks)

    cl = headers.get("content-length")
    if cl is not None:
        try:
            length = int(cl)
        except ValueError:
            return b""
        if length <= 0:
            return b""
        return await reader.readexactly(length)

    if allow_read_until_close:
        data = bytearray()
        try:
            while True:
                chunk = await reader.read(65536)
                if not chunk:
                    break
                data.extend(chunk)
                if len(data) > MAX_RESPONSE_BUFFER_BYTES:
                    break
        except Exception:
            pass
        return bytes(data)

    return b""


def connection_will_close(start_line: str, headers: dict) -> bool:
    conn = headers.get("connection", "").lower()
    if "close" in conn:
        return True
    if "keep-alive" in conn:
        return False
    return "HTTP/1.0" in start_line


def serialize_response(status_line: str, headers: dict, body: bytes) -> bytes:
    header_lines = [f"{k}: {v}" for k, v in headers.items() if k.lower() != "transfer-encoding"]
    header_lines.append(f"content-length: {len(body)}")
    head = status_line + "\r\n" + "\r\n".join(header_lines) + "\r\n\r\n"
    return head.encode("iso-8859-1") + body


# ---------------------------------------------------------------------------
# Апстрим: один запрос -> один ответ, с кэшем на запись/чтение
# ---------------------------------------------------------------------------

async def fetch_upstream(scheme: str, host: str, port: int, ip: str, method: str, path: str,
                          version: str, raw_header_lines: list, body: bytes):
    """Открывает отдельное соединение к реальному хосту, отправляет один запрос, читает один ответ."""
    if scheme == "https":
        client_ctx = ssl.create_default_context()
        remote_reader, remote_writer = await asyncio.wait_for(
            asyncio.open_connection(ip, port, ssl=client_ctx, server_hostname=host), timeout=15
        )
    else:
        remote_reader, remote_writer = await asyncio.wait_for(
            asyncio.open_connection(ip, port), timeout=15
        )

    header_lines = [h for h in raw_header_lines if not h.lower().startswith("connection:")]
    header_lines.append("Connection: close")
    req = f"{method} {path} {version}\r\n" + "\r\n".join(header_lines) + "\r\n\r\n"
    remote_writer.write(req.encode("iso-8859-1"))
    if body:
        remote_writer.write(body)
    await remote_writer.drain()

    head = await read_head(remote_reader)
    if head is None:
        remote_writer.close()
        raise ConnectionError("upstream closed before sending headers")
    status_line, resp_headers, _raw = head
    resp_body = await read_body(remote_reader, resp_headers, allow_read_until_close=True)
    remote_writer.close()
    return status_line, resp_headers, resp_body


async def serve_one_request(client_reader, client_writer, scheme: str, host: str, port: int, ip: str) -> bool:
    """Читает один HTTP-запрос от клиента, отвечает (из кэша или с апстрима). True — держать соединение дальше."""
    head = await read_head(client_reader)
    if head is None:
        return False
    start_line, headers, raw_header_lines = head
    parts = start_line.split(" ", 2)
    if len(parts) < 3:
        return False
    method, target, version = parts

    req_body = await read_body(client_reader, headers, allow_read_until_close=False)

    full_url = f"{scheme}://{host}{'' if port in (80, 443) else ':' + str(port)}{target}"

    cached = cache.lookup(method, full_url)
    if cached is not None:
        status, resp_headers, resp_body = cached
        status_line = f"{version} {status} CACHED"
        print(f"[SandboxProxy] HIT {method} {full_url}", flush=True)
    else:
        try:
            status_line, resp_headers, resp_body = await fetch_upstream(
                scheme, host, port, ip, method, target, version, raw_header_lines, req_body
            )
        except Exception as err:
            await send_error(client_writer, "502 Bad Gateway", f"Upstream error: {err}")
            return False
        status_code = int(status_line.split(" ", 2)[1]) if len(status_line.split(" ")) > 1 else 0
        stored = cache.store(method, full_url, status_code, resp_headers, resp_body)
        print(f"[SandboxProxy] {'STORE' if stored else 'MISS'} {method} {full_url}", flush=True)

    client_writer.write(serialize_response(status_line, resp_headers, resp_body))
    await client_writer.drain()
    return not connection_will_close(start_line, headers)


async def run_request_loop(client_reader, client_writer, scheme: str, host: str, port: int, ip: str):
    try:
        while True:
            keep_going = await serve_one_request(client_reader, client_writer, scheme, host, port, ip)
            if not keep_going:
                break
    except (asyncio.IncompleteReadError, ConnectionError, ssl.SSLError):
        pass
    except Exception as err:
        print(f"[SandboxProxy] Ошибка в цикле запросов {host}: {err}", flush=True)
    finally:
        try:
            client_writer.close()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Обработка входящего соединения
# ---------------------------------------------------------------------------

async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    head = await read_head(reader, timeout=10)
    if head is None:
        writer.close()
        return
    start_line, headers, _raw = head
    parts = start_line.split(" ", 2)
    if len(parts) < 3:
        await send_error(writer, "400 Bad Request", "Malformed HTTP request")
        return
    method, target, version = parts

    if not check_proxy_auth(headers):
        await send_error(writer, "407 Proxy Authentication Required", "Invalid proxy token")
        return

    try:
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

            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()

            if MITM_ENABLED and port == 443:
                cert_path, key_path = mitm_ca.cert_for_host(host)
                server_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                server_ctx.load_cert_chain(cert_path, key_path)
                loop = asyncio.get_running_loop()
                transport = writer.transport
                protocol = transport.get_protocol()
                try:
                    new_reader = asyncio.StreamReader(loop=loop)
                    new_proto = asyncio.StreamReaderProtocol(new_reader, loop=loop)
                    new_transport = await loop.start_tls(transport, new_proto, server_ctx, server_side=True)
                except Exception as err:
                    print(f"[SandboxProxy] TLS-handshake с песочницей не удался для {host}: {err}", flush=True)
                    writer.close()
                    return
                new_proto.connection_made(new_transport)
                new_writer = asyncio.StreamWriter(new_transport, new_proto, new_reader, loop)
                await run_request_loop(new_reader, new_writer, "https", host, port, ip)
            else:
                # MITM недоступен/выключен или нестандартный порт — прежнее поведение: слепой туннель
                remote_reader, remote_writer = await asyncio.wait_for(
                    asyncio.open_connection(ip, port), timeout=12
                )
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
            req_body = await read_body(reader, headers, allow_read_until_close=False)
            full_url = f"http://{host}{'' if port == 80 else ':' + str(port)}{path}"

            cached = cache.lookup(method, full_url)
            if cached is not None:
                status, resp_headers, resp_body = cached
                status_line = f"{version} {status} CACHED"
                print(f"[SandboxProxy] HIT {method} {full_url}", flush=True)
            else:
                raw_header_lines = [h for h in _raw if not h.lower().startswith(("proxy-authorization", "proxy-connection"))]
                try:
                    status_line, resp_headers, resp_body = await fetch_upstream(
                        "http", host, port, ip, method, path, version, raw_header_lines, req_body
                    )
                except Exception as err:
                    await send_error(writer, "502 Bad Gateway", f"Proxy error: {err}")
                    return
                status_code = int(status_line.split(" ", 2)[1]) if len(status_line.split(" ")) > 1 else 0
                stored = cache.store(method, full_url, status_code, resp_headers, resp_body)
                print(f"[SandboxProxy] {'STORE' if stored else 'MISS'} {method} {full_url}", flush=True)

            writer.write(serialize_response(status_line, resp_headers, resp_body))
            await writer.drain()
            writer.close()
    except Exception as err:
        try:
            await send_error(writer, "502 Bad Gateway", f"Proxy error: {err}")
        except Exception:
            pass
        try:
            writer.close()
        except Exception:
            pass


async def main():
    server = await asyncio.start_server(handle_client, LISTEN_HOST, LISTEN_PORT)
    mode = "MITM+кэш" if MITM_ENABLED else "прозрачный туннель (кэш выключен)"
    print(f"[SandboxProxy] Listening on {LISTEN_HOST}:{LISTEN_PORT} (domains={len(ALLOWED_DOMAINS)}, режим={mode})", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
