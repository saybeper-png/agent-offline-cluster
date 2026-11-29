#!/usr/bin/env python3
"""
Дисковый кэш HTTP-ответов для allowlist-прокси (см. SECURITY.md, раздел "Кэш прокси").

Не строгий HTTP-кэш из RFC 9111 — упрощённая эвристика под конкретную задачу:
параллельные/повторные задачи в песочнице часто тянут один и тот же файл/ответ
API в пределах короткого окна, а TTL по умолчанию (CACHE_DEFAULT_TTL_SEC) экономит
именно это, даже если сервер не прислал Cache-Control.

Правила:
- кэшируются только GET с кодом ответа 200;
- Cache-Control: no-store (или private, если respect_private=True) — не кэшируется;
- freshness: max-age из Cache-Control, иначе Expires, иначе CACHE_DEFAULT_TTL_SEC;
- ответы крупнее MAX_ENTRY_BYTES не кэшируются (чтобы один большой файл не вымыл весь кэш);
- простой лимит суммарного размера кэша (CACHE_MAX_BYTES) со сбросом старых файлов при превышении.
"""
import hashlib
import json
import os
import re
import time

DEFAULT_TTL_SEC = int(os.environ.get("CACHE_DEFAULT_TTL_SEC", "600"))
MAX_ENTRY_BYTES = int(os.environ.get("CACHE_MAX_ENTRY_BYTES", str(64 * 1024 * 1024)))
MAX_CACHE_BYTES = int(os.environ.get("CACHE_MAX_BYTES", str(2 * 1024 * 1024 * 1024)))

_MAX_AGE_RE = re.compile(r"max-age=(\d+)")


def _cache_key(method: str, url: str) -> str:
    return hashlib.sha256((method.upper() + " " + url).encode("utf-8")).hexdigest()


def _parse_cache_control(headers: dict) -> dict:
    raw = headers.get("cache-control", "")
    parts = [p.strip().lower() for p in raw.split(",") if p.strip()]
    out = {"no-store": "no-store" in parts, "no-cache": "no-cache" in parts, "private": "private" in parts}
    m = _MAX_AGE_RE.search(raw.lower())
    out["max_age"] = int(m.group(1)) if m else None
    return out


class DiskResponseCache:
    def __init__(self, cache_dir: str, respect_private: bool = False):
        self.cache_dir = cache_dir
        self.respect_private = respect_private
        os.makedirs(cache_dir, exist_ok=True)

    def _paths(self, key: str) -> tuple[str, str]:
        return (
            os.path.join(self.cache_dir, key + ".meta.json"),
            os.path.join(self.cache_dir, key + ".body"),
        )

    def lookup(self, method: str, url: str):
        """Возвращает (status, headers, body) если в кэше есть свежая запись, иначе None."""
        if method.upper() != "GET":
            return None
        key = _cache_key(method, url)
        meta_path, body_path = self._paths(key)
        if not (os.path.exists(meta_path) and os.path.exists(body_path)):
            return None
        try:
            with open(meta_path, "r", encoding="utf-8") as f:
                meta = json.load(f)
        except Exception:
            return None
        if time.time() > meta.get("expires_at", 0):
            return None
        try:
            with open(body_path, "rb") as f:
                body = f.read()
        except Exception:
            return None
        return meta["status"], meta["headers"], body

    def store(self, method: str, url: str, status: int, headers: dict, body: bytes) -> bool:
        """Сохраняет ответ в кэш, если это разрешено заголовками и лимитами. Возвращает True, если сохранено."""
        if method.upper() != "GET" or status != 200:
            return False
        if len(body) > MAX_ENTRY_BYTES:
            return False

        cc = _parse_cache_control(headers)
        if cc["no-store"]:
            return False
        if self.respect_private and cc["private"]:
            return False

        ttl = cc["max_age"] if cc["max_age"] is not None else DEFAULT_TTL_SEC
        if ttl <= 0:
            return False

        key = _cache_key(method, url)
        meta_path, body_path = self._paths(key)
        meta = {
            "url": url,
            "status": status,
            "headers": headers,
            "stored_at": time.time(),
            "expires_at": time.time() + ttl,
        }
        try:
            with open(body_path, "wb") as f:
                f.write(body)
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump(meta, f)
        except Exception:
            return False

        self._enforce_size_cap()
        return True

    def _enforce_size_cap(self) -> None:
        """Грубая очистка: если суммарный размер кэша превышен, удаляем самые старые записи."""
        try:
            entries = []
            total = 0
            for name in os.listdir(self.cache_dir):
                full = os.path.join(self.cache_dir, name)
                try:
                    stat = os.stat(full)
                except OSError:
                    continue
                total += stat.st_size
                entries.append((stat.st_mtime, full, stat.st_size))
            if total <= MAX_CACHE_BYTES:
                return
            entries.sort()  # старые первыми
            for mtime, full, size in entries:
                if total <= MAX_CACHE_BYTES:
                    break
                try:
                    os.remove(full)
                    total -= size
                except OSError:
                    pass
        except Exception:
            pass
