#!/usr/bin/env python3
"""
Локальный CA и генерация leaf-сертификатов "по требованию" для MITM-кэша прокси.

Зачем MITM вообще: без него прокси видит только CONNECT-туннель (непрозрачные байты TLS)
и не может ни прочитать запрос, ни закэшировать ответ. Здесь прокси терминирует TLS сам,
подписывая временный сертификат на нужный хост своим собственным CA, а исходящее
соединение к реальному хосту поднимает заново как обычный TLS-клиент.

CA создаётся один раз и переживает перезапуски шлюза (хранится в CA_DIR — см. ensureSandboxProxy
в sandboxProxyGateway.js, который монтирует туда именованный volume). Песочницы получают
публичный сертификат CA как доверенный через переменные REQUESTS_CA_BUNDLE/SSL_CERT_FILE
(см. pythonRunner.js) — приватный ключ CA в песочницы не попадает.
"""
import datetime
import ipaddress
import os
import threading

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

CA_COMMON_NAME = "AOC Sandbox Local MITM CA"  # <=64 байт — ограничение X.509 CN; подробности в SECURITY.md
CA_CERT_FILE = "ca.crt"
CA_KEY_FILE = "ca.key"
LEAF_VALID_DAYS = 825  # укладывается в текущий потолок большинства браузеров/клиентов
CA_VALID_DAYS = 3650


def _write_private(path: str, data: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)


class LocalMitmCa:
    """Держит CA в памяти, генерирует и кэширует leaf-сертификаты по hostname."""

    def __init__(self, ca_dir: str):
        self.ca_dir = ca_dir
        os.makedirs(ca_dir, exist_ok=True)
        self._lock = threading.Lock()
        self._leaf_cache: dict[str, tuple[str, str]] = {}  # host -> (cert_path, key_path)
        self.ca_cert, self.ca_key = self._load_or_create_ca()
        self.ca_cert_path = os.path.join(ca_dir, CA_CERT_FILE)

    def _load_or_create_ca(self):
        cert_path = os.path.join(self.ca_dir, CA_CERT_FILE)
        key_path = os.path.join(self.ca_dir, CA_KEY_FILE)
        if os.path.exists(cert_path) and os.path.exists(key_path):
            with open(key_path, "rb") as f:
                key = serialization.load_pem_private_key(f.read(), password=None)
            with open(cert_path, "rb") as f:
                cert = x509.load_pem_x509_certificate(f.read())
            return cert, key

        key = rsa.generate_private_key(public_exponent=65537, key_size=4096)
        subject = issuer = x509.Name([
            x509.NameAttribute(NameOID.COMMON_NAME, CA_COMMON_NAME),
        ])
        now = datetime.datetime.now(datetime.timezone.utc)
        cert = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=CA_VALID_DAYS))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(
                x509.KeyUsage(
                    digital_signature=True, key_cert_sign=True, crl_sign=True,
                    content_commitment=False, key_encipherment=False, data_encipherment=False,
                    key_agreement=False, encipher_only=False, decipher_only=False,
                ),
                critical=True,
            )
            # Современный OpenSSL (3.x) требует AKI на leaf-сертификате при построении цепочки;
            # AKI ссылается на SKI издателя, поэтому CA обязан иметь SubjectKeyIdentifier.
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
            .sign(key, hashes.SHA256())
        )

        _write_private(key_path, key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        ))
        with open(cert_path, "wb") as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM))
        return cert, key

    def _generate_leaf(self, host: str) -> tuple[str, str]:
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, host)])
        now = datetime.datetime.now(datetime.timezone.utc)

        try:
            san = x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(host))])
        except ValueError:
            san = x509.SubjectAlternativeName([x509.DNSName(host)])

        cert = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(self.ca_cert.subject)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=LEAF_VALID_DAYS))
            .add_extension(san, critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(
                x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(
                    self.ca_cert.extensions.get_extension_for_class(x509.SubjectKeyIdentifier).value
                ),
                critical=False,
            )
            .sign(self.ca_key, hashes.SHA256())
        )

        leaf_dir = os.path.join(self.ca_dir, "leaf")
        os.makedirs(leaf_dir, exist_ok=True)
        safe = host.replace("/", "_").replace("..", "_")
        cert_path = os.path.join(leaf_dir, safe + ".crt")
        key_path = os.path.join(leaf_dir, safe + ".key")
        with open(cert_path, "wb") as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM))
        _write_private(key_path, key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        ))
        return cert_path, key_path

    def cert_for_host(self, host: str) -> tuple[str, str]:
        """Возвращает (cert_path, key_path) для хоста, генерируя при первом обращении."""
        with self._lock:
            cached = self._leaf_cache.get(host)
            if cached:
                return cached
            paths = self._generate_leaf(host)
            self._leaf_cache[host] = paths
            return paths
