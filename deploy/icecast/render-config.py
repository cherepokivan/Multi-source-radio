#!/usr/bin/env python3
"""Render a private Icecast 2 configuration from environment variables."""
import os
import ipaddress
import pathlib
import sys
from xml.sax.saxutils import escape


def required(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        raise SystemExit(f"{name} is required; no Icecast config was written")
    return value


def text(name: str, default: str) -> str:
    return os.environ.get(name, default)


def integer(name: str, default: int, minimum: int, maximum: int) -> int:
    value = text(name, str(default))
    try:
        parsed = int(value)
    except ValueError:
        raise SystemExit(f"{name} must be an integer") from None
    if not minimum <= parsed <= maximum:
        raise SystemExit(f"{name} must be between {minimum} and {maximum}")
    return parsed


def xml(value: str) -> str:
    return escape(value)


def load_env_file(path: pathlib.Path) -> None:
    for number, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            raise SystemExit(f"Invalid environment entry at {path}:{number}")
        name, value = line.split("=", 1)
        name = name.strip()
        if not name.replace("_", "").isalnum() or not name[0].isalpha():
            raise SystemExit(f"Invalid environment variable name at {path}:{number}")
        os.environ.setdefault(name, value.strip())


def main() -> None:
    arguments = sys.argv[1:]
    if len(arguments) == 1:
        output = pathlib.Path(arguments[0])
    elif len(arguments) == 3 and arguments[0] == "--env-file":
        load_env_file(pathlib.Path(arguments[1]))
        output = pathlib.Path(arguments[2])
    else:
        raise SystemExit(f"Usage: {sys.argv[0]} [--env-file ENV_FILE] OUTPUT_XML")
    source_password = required("ICECAST_SOURCE_PASSWORD")
    admin_password = required("ICECAST_ADMIN_PASSWORD")
    if len(source_password) < 32:
        raise SystemExit("ICECAST_SOURCE_PASSWORD must contain at least 32 characters")
    if len(admin_password) < 32:
        raise SystemExit("ICECAST_ADMIN_PASSWORD must contain at least 32 characters")
    relay_password = text("ICECAST_RELAY_PASSWORD", "")
    if not relay_password:
        import secrets
        relay_password = secrets.token_urlsafe(32)
    elif len(relay_password) < 32:
        raise SystemExit("ICECAST_RELAY_PASSWORD must contain at least 32 characters")

    bind_addresses = [text("ICECAST_BIND_ADDRESS", "127.0.0.1").strip()]
    lan_bind_address = text("ICECAST_LAN_BIND_ADDRESS", "").strip()
    if lan_bind_address:
        bind_addresses.append(lan_bind_address)
    if any(not address or any(ch in address for ch in "\r\n\x00") for address in bind_addresses):
        raise SystemExit("Icecast bind addresses contain an invalid value")
    if len(set(bind_addresses)) != len(bind_addresses):
        raise SystemExit("Icecast bind addresses must be unique")
    for address in bind_addresses:
        try:
            ipaddress.ip_address(address)
        except ValueError:
            raise SystemExit(f"Icecast bind address must be an IP literal: {address}") from None
    port = integer("ICECAST_PORT", 8000, 1, 65535)
    max_clients = integer("ICECAST_MAX_CLIENTS", 1000, 1, 100000)
    max_sources = integer("ICECAST_MAX_SOURCES", 64, 1, 10000)
    location = text("ICECAST_LOCATION", "Self-hosted radio")
    admin_email = text("ICECAST_ADMIN_EMAIL", "admin@localhost")
    hostname = text("ICECAST_HOSTNAME", "localhost")
    admin_user = text("ICECAST_ADMIN_USER", "admin")
    if not admin_user or ":" in admin_user or any(ch in admin_user for ch in "\r\n\x00"):
        raise SystemExit("ICECAST_ADMIN_USER must be non-empty and cannot contain ':', CR, LF or NUL")
    base_dir = pathlib.Path(text("ICECAST_BASE_DIR", "/usr/share/icecast2"))
    web_root = pathlib.Path(text("ICECAST_WEB_ROOT", str(base_dir / "web")))
    admin_root = pathlib.Path(text("ICECAST_ADMIN_ROOT", str(base_dir / "admin")))
    log_dir = pathlib.Path(text("ICECAST_LOG_DIR", "/var/log/icecast2"))

    for name, path in (("ICECAST_BASE_DIR", base_dir), ("ICECAST_WEB_ROOT", web_root), ("ICECAST_ADMIN_ROOT", admin_root), ("ICECAST_LOG_DIR", log_dir)):
        if not path.is_dir():
            raise SystemExit(f"{name} directory does not exist: {path}")
    if not os.access(log_dir, os.W_OK):
        raise SystemExit(f"ICECAST_LOG_DIR is not writable by the current user: {log_dir}")
    listen_sockets = "\n".join(
        f"  <listen-socket>\n    <port>{port}</port>\n    <bind-address>{xml(address)}</bind-address>\n  </listen-socket>"
        for address in bind_addresses
    )

    config = f'''<?xml version="1.0" encoding="UTF-8"?>
<icecast>
  <location>{xml(location)}</location>
  <admin>{xml(admin_email)}</admin>
  <limits>
    <clients>{max_clients}</clients>
    <sources>{max_sources}</sources>
    <queue-size>524288</queue-size>
    <client-timeout>30</client-timeout>
    <header-timeout>15</header-timeout>
    <source-timeout>10</source-timeout>
    <burst-on-connect>0</burst-on-connect>
  </limits>
  <authentication>
    <source-password>{xml(source_password)}</source-password>
    <relay-password>{xml(relay_password)}</relay-password>
    <admin-user>{xml(admin_user)}</admin-user>
    <admin-password>{xml(admin_password)}</admin-password>
  </authentication>
  <hostname>{xml(hostname)}</hostname>
{listen_sockets}
  <fileserve>1</fileserve>
  <paths>
    <basedir>{xml(str(base_dir))}</basedir>
    <logdir>{xml(str(log_dir))}</logdir>
    <webroot>{xml(str(web_root))}</webroot>
    <adminroot>{xml(str(admin_root))}</adminroot>
  </paths>
  <logging>
    <accesslog>access.log</accesslog>
    <errorlog>error.log</errorlog>
    <loglevel>3</loglevel>
    <logsize>10000</logsize>
  </logging>
  <security>
    <chroot>0</chroot>
  </security>
</icecast>
'''
    output.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(output, flags, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as config_file:
        config_file.write(config)
    os.chmod(output, 0o600)
    print(f"Wrote private Icecast config: {output}")


if __name__ == "__main__":
    main()
