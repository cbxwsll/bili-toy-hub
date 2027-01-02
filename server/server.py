#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""BiliToy Hub - self-hosted companion server for the Bilibili Toy launcher.

Standard library only (http.server + sqlite3 + secrets + urllib ...).
No pip dependencies, no framework, no email verification codes, no gating.

Account model (site SSO, version 2)
-----------------------------------
* Email identities belong to the site-wide account centre (chat-app, reached
  through the site-root /api/auth/*).  Toy Hub stores NO passwords and NO email
  sessions.  It validates an SSO Bearer token or the `skylin_sso` cookie by
  calling  <TOY_HUB_AUTH_BASE>/api/auth/me  and keys that user's data by
  owner_key = "u:<chat-app user id>".
* Bilibili identities are independent and issued by this server through
  POST /api/bili/login.  Their data is keyed by owner_key = "b:<mid>" and the
  stable `bili_token` is stored in bili_links.
* POST /api/bili/link (site-account auth only) binds a `mid` to the signed-in
  site account.  If the `mid` is still a standalone Bilibili identity, its data
  is merged into "u:<id>" and its Bili token then resolves there as well.  A
  `mid` owned by a different site account returns 409.

Run:
    python server.py

Environment:
    TOY_HUB_PORT       listen port (default 8788)
    TOY_HUB_HOST       bind address (default 127.0.0.1)
    TOY_HUB_DATA       data directory (default ./data, DB at <data>/toyhub.db)
    TOY_HUB_SUPPORT    path to support.json (default ./support.json)
    TOY_HUB_AUTH_BASE  site account centre base URL (default http://127.0.0.1:8080)
"""

from __future__ import annotations

import base64
import gzip
import html
import http.cookiejar
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
import zlib
from contextlib import contextmanager
from datetime import datetime, timezone
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlencode, urljoin, urlsplit

APP_NAME = "BiliToy Hub"
VERSION = "2.0.0"
SCHEMA_VERSION = 2

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = (BASE_DIR / "web").resolve()


def _env_path(name: str, default: Path) -> Path:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    return Path(raw).expanduser().resolve()


DATA_DIR = _env_path("TOY_HUB_DATA", BASE_DIR / "data")
DB_PATH = DATA_DIR / "toyhub.db"
SUPPORT_PATH = _env_path("TOY_HUB_SUPPORT", BASE_DIR / "support.json")

HOST = (os.environ.get("TOY_HUB_HOST") or "127.0.0.1").strip() or "127.0.0.1"

try:
    PORT = int(os.environ.get("TOY_HUB_PORT", "8788"))
except ValueError:
    sys.stderr.write("[toyhub] TOY_HUB_PORT must be an integer\n")
    raise SystemExit(2)
if not 1 <= PORT <= 65535:
    sys.stderr.write("[toyhub] TOY_HUB_PORT must be between 1 and 65535\n")
    raise SystemExit(2)

# Site-wide account centre (chat-app).  Used only for GET /api/auth/me.
AUTH_BASE = (os.environ.get("TOY_HUB_AUTH_BASE") or "http://127.0.0.1:8080").strip().rstrip("/")
AUTH_TIMEOUT = 6.0
SSO_COOKIE = "skylin_sso"
WEB_BILI_COOKIE = "toyhub_bili"

# Public Bilibili Toy plaza upstream.  Browsers cannot call api.bilibili.com
# directly from this origin (CORS), so the public toy list is fetched here.
BILI_BASE = (os.environ.get("TOY_HUB_BILI_BASE") or "https://api.bilibili.com").strip().rstrip("/")
BILI_TIMEOUT = 12.0
BILI_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

# BiliToy Web runtime.  Toy inner pages live on www.bilitoy.com and are
# proxied below our own origin so the site can run them without a browser
# extension or the Windows launcher.  Passport is used only for the optional
# web Bilibili login; passwords are never stored.
PLAY_BASE = (os.environ.get("TOY_HUB_PLAY_BASE") or "https://www.bilibilitoy.com").strip().rstrip("/")
PLAY_OUTER_BASE = (os.environ.get("TOY_HUB_WEB_BASE") or "https://www.bilibili.com").strip().rstrip("/")
PASSPORT_BASE = (
    os.environ.get("TOY_HUB_PASSPORT_BASE") or "https://passport.bilibili.com"
).strip().rstrip("/")
PLAY_UPSTREAM_TIMEOUT = 25.0
PLAY_MAX_BYTES = 64 * 1024 * 1024
PLAY_SHIM_VERSION = "1"
PLAY_ROUTE_TTL = 600.0
PLAY_ROUTE_CACHE = {}
PLAY_ROUTE_LOCK = threading.Lock()

_HASHED_ASSET_RE = re.compile(r"[-.]([A-Za-z0-9_-]{8,})(?=\.[A-Za-z0-9]+$)")


def play_asset_cache_control(filename: str) -> str:
    """Long-cache only content-hashed filenames; keep other Toy assets short."""
    match = _HASHED_ASSET_RE.search(filename or "")
    if not match:
        return "public, max-age=86400"
    token = match.group(1)
    has_letter = bool(re.search(r"[A-Za-z]", token))
    has_digit = bool(re.search(r"[0-9]", token))
    has_mixed_case = bool(re.search(r"[a-z]", token)) and bool(re.search(r"[A-Z]", token))
    if has_letter and (has_digit or has_mixed_case):
        return "public, max-age=31536000, immutable"
    return "public, max-age=86400"


PLAY_CSP = (
    "default-src 'self' https: http: data: blob:; "
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https: http:; "
    "style-src 'self' 'unsafe-inline' https: http:; "
    "img-src 'self' data: blob: https: http:; "
    "media-src 'self' data: blob: https: http:; "
    "font-src 'self' data: https: http:; "
    "connect-src 'self' https: http:; frame-src 'self' data: blob: https: http:; "
    "worker-src 'self' blob:; object-src 'none'; base-uri 'self'; "
    "form-action 'self' https: http:; frame-ancestors 'self'"
)
BILI_LOGIN_CSP = PLAY_CSP.replace("frame-ancestors 'self'", "frame-ancestors 'none'")
TOY_CATEGORIES = ("ALL", "GAME", "INTERACTIVE_PLAY", "TOOL", "TEST", "GUIDE", "COLLECTION", "OTHER")
TOY_PAGE_SIZE_DEFAULT = 24
TOY_PAGE_SIZE_MAX = 48
TOY_SEARCH_MAX = 80

MAX_BODY_BYTES = 2 * 1024 * 1024          # hard cap for any request body
MAX_CLOUD_BYTES = 1024 * 1024             # 1 MiB serialized cloud payload
DEFAULT_SUPPORT = {
    # Author homepage. Never point this at "./" (the Toy Hub page itself).
    "webpage": "https://skylin.xin/",
    # Placeholder, override in support.json with the real repository URL.
    "project_url": "",
    "bilibili": "https://space.bilibili.com/3493273855330891/",
    "message": "关注、点赞、投币、收藏都只是支持，不是使用条件。",
}

MID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
PLAY_PATH_RE = re.compile(
    r"^/play/([A-Za-z0-9_.-]{1,80})/([0-9]{1,40})-v([0-9]{1,12})(/.*)?$"
)
PLAY_SHIM_FILES = {
    "play-shim.js": "text/javascript; charset=utf-8",
    "play-shell.js": "text/javascript; charset=utf-8",
}


# --------------------------------------------------------------------------- #
# Errors
# --------------------------------------------------------------------------- #
class ApiError(Exception):
    """An expected API failure with an HTTP status and a safe, user-facing note."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


class AuthUnavailable(Exception):
    """The site account centre could not be reached or returned garbage."""


# --------------------------------------------------------------------------- #
# Small helpers
# --------------------------------------------------------------------------- #
def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def is_bili_owner(owner_key: str) -> bool:
    return owner_key.startswith("b:")


def owner_id(owner_key: str) -> str:
    return owner_key.split(":", 1)[1] if ":" in owner_key else owner_key


def maybe_int(value: str):
    text = str(value)
    if text.lstrip("-").isdigit():
        try:
            return int(text)
        except ValueError:
            pass
    return text


# --------------------------------------------------------------------------- #
# Bilibili Toy plaza (public, read-only upstream proxy)
# --------------------------------------------------------------------------- #
def bili_toy_json(path: str) -> dict:
    """Fetch one public Bilibili Toy plaza endpoint (server-side, no cookies)."""
    request = urllib.request.Request(
        BILI_BASE + path,
        headers={
            "User-Agent": BILI_USER_AGENT,
            "Referer": "https://www.bilibili.com/",
            "Accept": "application/json, text/plain, */*",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=BILI_TIMEOUT) as response:
            if response.status != 200:
                raise ApiError(502, "B 站 Toy 接口暂时不可用")
            raw = response.read(2 * 1024 * 1024 + 1)
    except urllib.error.HTTPError:
        raise ApiError(502, "B 站 Toy 接口暂时不可用")
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ApiError(502, "无法连接 B 站 Toy 接口，请稍后再试")
    if len(raw) > 2 * 1024 * 1024:
        raise ApiError(502, "B 站 Toy 接口返回的数据过大")
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise ApiError(502, "B 站 Toy 接口返回了无法解析的数据")
    if not isinstance(payload, dict) or payload.get("code") != 0:
        raise ApiError(502, "B 站 Toy 接口返回了错误")
    data = payload.get("data")
    if not isinstance(data, dict):
        raise ApiError(502, "B 站 Toy 接口没有返回数据")
    return data


def _toy_text(value, limit: int) -> str:
    if value is None:
        return ""
    return str(value).strip()[:limit]


def normalize_toy(raw) -> dict | None:
    """Keep only the public fields the web plaza needs."""
    if not isinstance(raw, dict):
        return None
    toy_id = raw.get("id")
    if toy_id is None:
        toy_id = raw.get("toy_id")
    title = _toy_text(raw.get("title"), 200)
    url = _toy_text(raw.get("url"), 500)
    if toy_id is None or not title or not url:
        return None
    try:
        scheme = urlsplit(url).scheme.lower()
    except ValueError:
        return None
    if scheme not in ("http", "https"):
        return None

    user = raw.get("user_info") if isinstance(raw.get("user_info"), dict) else {}

    def as_int(value) -> int:
        try:
            return int(value)
        except (TypeError, ValueError):
            return 0

    try:
        path = urlsplit(url).path
    except ValueError:
        path = ""
    slug_match = re.search(r"/toy/([^/]+)", path)
    slug = unquote(slug_match.group(1)) if slug_match else ""
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", slug) or slug in (".", ".."):
        slug = ""
    version = as_int(raw.get("version") or 0)
    play_path = ""
    if slug and version > 0:
        play_path = "play/{}/{}-v{}/".format(quote(slug, safe=""), quote(str(toy_id), safe=""), version)

    return {
        "id": toy_id,
        "title": title,
        "url": url,
        "poster_url": _toy_text(raw.get("poster_url") or raw.get("poster") or "", 500),
        "category": _toy_text(raw.get("category") or "", 40).upper(),
        "author": _toy_text(user.get("name") or raw.get("author") or "", 80),
        "author_mid": as_int(user.get("mid") or raw.get("author_mid") or 0),
        "author_face": _toy_text(user.get("face") or raw.get("author_face") or "", 500),
        "play_count": as_int(raw.get("play_count") or 0),
        "version": version,
        "slug": slug,
        "play_path": play_path,
    }


def toy_detail(toy_id: str) -> dict:
    """Fetch one Toy's public metadata for the web runner (author info, version)."""
    try:
        data = bili_toy_json("/x/toy/detail?" + urlencode({"id": toy_id}))
    except ApiError:
        return {}
    return data if isinstance(data, dict) else {}


# --------------------------------------------------------------------------- #
# Web Toy runner: resolve the real inner build from Bilibili's outer page
# --------------------------------------------------------------------------- #
def _fetch_play_bytes(url: str, limit: int = 2 * 1024 * 1024):
    """GET without cookies; return (status, decompressed bytes).  0 = network error."""
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": BILI_USER_AGENT,
            "Referer": "https://www.bilibili.com/",
            "Accept": "text/html,application/xhtml+xml,application/javascript,*/*",
            "Accept-Encoding": "identity",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=BILI_TIMEOUT) as response:
            raw = response.read(limit + 1)
            encoding = (response.headers.get("Content-Encoding") or "").strip().lower()
            status = response.status
    except urllib.error.HTTPError as exc:
        return exc.code, b""
    except (urllib.error.URLError, TimeoutError, OSError):
        return 0, b""
    if len(raw) > limit:
        raw = raw[:limit]
    if encoding in ("gzip", "x-gzip"):
        try:
            raw = gzip.decompress(raw)
        except OSError:
            return 0, b""
    elif encoding == "deflate":
        try:
            raw = zlib.decompress(raw)
        except zlib.error:
            return 0, b""
    elif encoding and encoding != "identity":
        return 0, b""
    return status, raw


def _play_prefix_from_outer(slug: str):
    """Fetch bilibili.com/toy/<slug>/ and extract the real inner iframe path."""
    outer = PLAY_OUTER_BASE + "/toy/" + quote(slug, safe="") + "/index.html"
    status, raw = _fetch_play_bytes(outer)
    if status != 200 or not raw:
        return None
    text = raw.decode("utf-8", "replace")
    match = re.search(r"<iframe\b[^>]*\bsrc\s*=\s*[\"']([^\"']+)[\"']", text, flags=re.IGNORECASE)
    if not match:
        return None
    try:
        inner = urljoin(outer, match.group(1))
        path = unquote(urlsplit(inner).path)
    except ValueError:
        return None
    expected = "/toy/" + slug + "/"
    if not path.startswith(expected) or "\\" in path or ".." in path.split("/"):
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in path):
        return None
    prefix = path.rsplit("/", 1)[0] + "/"
    if not prefix.startswith(expected):
        return None
    return {"prefix": prefix, "source": "unversioned" if prefix == expected else "versioned"}


def _play_prefix_unversioned(slug: str):
    """Some login-gated Toys still expose a public unversioned entry."""
    url = PLAY_BASE + "/toy/" + quote(slug, safe="") + "/index.html"
    status, raw = _fetch_play_bytes(url, limit=64 * 1024)
    if status == 200 and raw:
        return {"prefix": "/toy/" + slug + "/", "source": "unversioned"}
    return None


def _play_prefix_from_versioned(slug: str, toy_id: str, version: int):
    """Follow a public versioned entry's redirect to the real inner build.

    Some watermark-gated Toys hide the iframe on the outer page but still
    serve the versioned index as a 302 to a public build (e.g. fx-simple).
    Only the same Bilibili Toy host and /toy/<slug>/ subtree are accepted;
    login gates and error shells are rejected.
    """
    try:
        version_text = str(int(version))
    except (TypeError, ValueError):
        return None
    url = (
        PLAY_BASE
        + "/toy/"
        + quote(slug, safe="")
        + "/"
        + quote(str(toy_id), safe="")
        + "-v"
        + version_text
        + "/index.html"
    )
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": BILI_USER_AGENT,
            "Referer": "https://www.bilibili.com/",
            "Accept": "text/html,application/xhtml+xml,application/javascript,*/*",
            "Accept-Encoding": "identity",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=BILI_TIMEOUT) as response:
            status = response.status
            raw = response.read(64 * 1024 + 1)
            encoding = (response.headers.get("Content-Encoding") or "").strip().lower()
            final_url = response.geturl()
    except urllib.error.HTTPError:
        return None
    except (urllib.error.URLError, TimeoutError, OSError):
        return None
    if status != 200 or not raw:
        return None
    if encoding in ("gzip", "x-gzip"):
        try:
            raw = gzip.decompress(raw)
        except OSError:
            return None
    elif encoding == "deflate":
        try:
            raw = zlib.decompress(raw)
        except zlib.error:
            return None
    elif encoding and encoding != "identity":
        return None
    try:
        final = urlsplit(final_url)
        play_base = urlsplit(PLAY_BASE)
    except ValueError:
        return None
    if final.scheme not in ("http", "https") or final.netloc.lower() != play_base.netloc.lower():
        return None
    path = unquote(final.path)
    expected = "/toy/" + slug + "/"
    if not path.startswith(expected) or "\\" in path or ".." in path.split("/"):
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in path):
        return None
    text = raw.decode("utf-8", "ignore")
    if "__TOY_LOGIN_GATE__" in text or "login-gate/index.js" in text or "出错啦" in text:
        return None
    prefix = path.rsplit("/", 1)[0] + "/"
    if not prefix.startswith(expected):
        return None
    return {
        "prefix": prefix,
        "source": "unversioned" if prefix == expected else "versioned",
    }


def resolve_play_route(slug: str, toy_id: str, version: int, force: bool = False):
    """Resolve the upstream inner prefix; cache it for asset requests.

    Bilibili's outer page has the authoritative build id (often different from
    the public detail version).  For login-gated Toys we try the public
    unversioned entry; if even that is unavailable we return None and the
    handler serves an explanatory page instead of a broken iframe.
    """
    key = slug + ":" + str(toy_id)
    now = time.monotonic()
    with PLAY_ROUTE_LOCK:
        cached = PLAY_ROUTE_CACHE.get(key)
    if cached and not force and cached.get("expires", 0) > now:
        return cached

    stale = cached if cached and cached.get("prefix") else None
    route = _play_prefix_from_outer(slug)
    if route is None:
        route = _play_prefix_from_versioned(slug, str(toy_id), version)
    if route is None:
        route = _play_prefix_unversioned(slug)
    if route is None:
        outer = PLAY_OUTER_BASE + "/toy/" + quote(slug, safe="") + "/index.html"
        status, _ = _fetch_play_bytes(outer)
        if status == 0 and stale is not None:
            return stale
        return None
    route["expires"] = now + PLAY_ROUTE_TTL
    with PLAY_ROUTE_LOCK:
        PLAY_ROUTE_CACHE[key] = route
    return route


# --------------------------------------------------------------------------- #
# Bilibili web login (passport) - optional, no QR and no stored password
# --------------------------------------------------------------------------- #
def _der_read(data: bytes, offset: int):
    """Read one DER TLV; return (tag, value, next_offset)."""
    if offset >= len(data):
        raise ValueError("truncated DER")
    tag = data[offset]
    offset += 1
    if offset >= len(data):
        raise ValueError("truncated DER length")
    first = data[offset]
    offset += 1
    if first < 0x80:
        length = first
    else:
        count = first & 0x7F
        if count == 0 or count > 4 or offset + count > len(data):
            raise ValueError("invalid DER length")
        length = int.from_bytes(data[offset:offset + count], "big")
        offset += count
    end = offset + length
    if end > len(data):
        raise ValueError("truncated DER value")
    return tag, data[offset:end], end


def _rsa_public_numbers_from_pem(pem: str):
    """Parse an X.509 SubjectPublicKeyInfo PEM into (modulus, exponent)."""
    lines = [
        line.strip()
        for line in (pem or "").splitlines()
        if line.strip() and not line.strip().startswith("-----")
    ]
    if not lines:
        raise ValueError("empty public key")
    der = base64.b64decode("".join(lines))
    tag, top, _ = _der_read(der, 0)
    if tag != 0x30:
        raise ValueError("not a SubjectPublicKeyInfo")
    pos = 0
    _, _, pos = _der_read(top, pos)          # AlgorithmIdentifier
    tag, bits, _ = _der_read(top, pos)       # BIT STRING
    if tag != 0x03 or not bits:
        raise ValueError("missing public key bit string")
    if bits[0] != 0:
        raise ValueError("unsupported unused-bit count")
    inner = bits[1:]
    tag, seq, _ = _der_read(inner, 0)
    if tag != 0x30:
        raise ValueError("not an RSAPublicKey")
    pos = 0
    tag, mod, pos = _der_read(seq, pos)
    if tag != 0x02:
        raise ValueError("missing RSA modulus")
    tag, exp, pos = _der_read(seq, pos)
    if tag != 0x02:
        raise ValueError("missing RSA exponent")
    return int.from_bytes(mod, "big"), int.from_bytes(exp, "big")


def _rsa_encrypt_pkcs1v15(message: bytes, modulus: int, exponent: int) -> bytes:
    """RSAES-PKCS1-v1_5 encryption using the standard library only."""
    size = (modulus.bit_length() + 7) // 8
    if len(message) > size - 11:
        raise ValueError("message too long for RSA key")
    padding_len = size - len(message) - 3
    padding = bytearray()
    while len(padding) < padding_len:
        byte = secrets.randbelow(255) + 1  # never zero
        padding.append(byte)
    encoded = b"\x00\x02" + bytes(padding) + b"\x00" + message
    number = pow(int.from_bytes(encoded, "big"), exponent, modulus)
    return number.to_bytes(size, "big")


def encrypt_bili_password(password: str, pem: str, salt: str) -> str:
    modulus, exponent = _rsa_public_numbers_from_pem(pem)
    encrypted = _rsa_encrypt_pkcs1v15((salt + password).encode("utf-8"), modulus, exponent)
    return base64.b64encode(encrypted).decode("ascii")


def _bili_passport_request(path: str, form: dict | None = None, opener=None, extra=None):
    """Call a passport endpoint and return (json_payload, cookie_jar)."""
    headers = {
        "User-Agent": BILI_USER_AGENT,
        "Referer": "https://passport.bilibili.com/login",
        "Accept": "application/json, text/plain, */*",
    }
    if extra:
        headers.update(extra)
    data = None
    if form is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        headers["Origin"] = "https://passport.bilibili.com"
        data = urlencode(form).encode("utf-8")
    request = urllib.request.Request(PASSPORT_BASE + path, data=data, headers=headers, method="POST" if data else "GET")
    jar = http.cookiejar.CookieJar()
    own_opener = opener is None
    if own_opener:
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    try:
        with opener.open(request, timeout=BILI_TIMEOUT) as response:
            raw = response.read(2 * 1024 * 1024 + 1)
    except urllib.error.HTTPError as exc:
        raise ApiError(502, "B 站登录接口暂时不可用（HTTP {}）".format(exc.code))
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ApiError(502, "无法连接 B 站登录接口，请稍后再试")
    if len(raw) > 2 * 1024 * 1024:
        raise ApiError(502, "B 站登录接口返回的数据过大")
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise ApiError(502, "B 站登录接口返回了无法解析的数据")
    if not isinstance(payload, dict):
        raise ApiError(502, "B 站登录接口返回了错误")
    return payload, jar


def bili_web_captcha() -> dict:
    payload, _ = _bili_passport_request("/x/passport-login/captcha?source=main_web")
    if payload.get("code") != 0:
        raise ApiError(502, "B 站验证码接口暂时不可用")
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    geetest = data.get("geetest") if isinstance(data.get("geetest"), dict) else {}
    gt = str(geetest.get("gt") or "")
    challenge = str(geetest.get("challenge") or "")
    token = str(data.get("token") or "")
    if not gt or not challenge or not token:
        raise ApiError(502, "B 站验证码接口没有返回完整参数")
    return {"gt": gt, "challenge": challenge, "token": token, "type": str(data.get("type") or "geetest")}


def _bili_profile_from_jar(jar) -> dict:
    """Read the real Bilibili profile using the cookies from a successful login."""
    if not any(cookie.name == "SESSDATA" for cookie in jar):
        raise ApiError(401, "B 站登录未返回登录态；如果触发安全校验，请稍后重试")
    cookie_header = "; ".join("{}={}".format(cookie.name, cookie.value) for cookie in jar)
    nav_request = urllib.request.Request(
        BILI_BASE + "/x/web-interface/nav",
        headers={
            "User-Agent": BILI_USER_AGENT,
            "Referer": "https://www.bilibili.com/",
            "Cookie": cookie_header,
            "Accept": "application/json, text/plain, */*",
        },
    )
    try:
        with urllib.request.urlopen(nav_request, timeout=BILI_TIMEOUT) as response:
            raw = response.read(2 * 1024 * 1024)
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError):
        raise ApiError(502, "B 站登录成功，但读取账号资料失败，请稍后再试")
    try:
        nav = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise ApiError(502, "B 站账号资料返回了无法解析的数据")
    data = nav.get("data") if isinstance(nav, dict) and isinstance(nav.get("data"), dict) else {}
    if nav.get("code") != 0 or not data.get("isLogin"):
        raise ApiError(401, "B 站登录未生效或登录态已失效")
    return {
        "mid": str(data.get("mid") or ""),
        "uname": str(data.get("uname") or "B 站用户")[:80],
        "face": str(data.get("face") or "")[:2048],
        "level": int((data.get("level_info") or {}).get("current_level") or data.get("level") or 0),
    }


def bili_web_login(username: str, password: str, token: str, challenge: str, validate: str, seccode: str) -> dict:
    """Exchange Bilibili credentials for a real profile.  Password/cookies are not stored."""
    key_payload, _ = _bili_passport_request("/x/passport-login/web/key")
    if key_payload.get("code") != 0 or not isinstance(key_payload.get("data"), dict):
        raise ApiError(502, "B 站登录公钥接口暂时不可用")
    key_data = key_payload["data"]
    try:
        encrypted = encrypt_bili_password(password, str(key_data.get("key") or ""), str(key_data.get("hash") or ""))
    except (ValueError, TypeError):
        raise ApiError(502, "无法加密登录参数，请稍后再试")

    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    form = {
        "source": "main_web",
        "username": username,
        "password": encrypted,
        "keep": "true",
        "token": token,
        "challenge": challenge,
        "validate": validate,
        "seccode": seccode,
    }
    payload, _ = _bili_passport_request("/x/passport-login/web/login", form=form, opener=opener)
    code = payload.get("code")
    if code == 0:
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        if data.get("status") == 2:
            raise ApiError(403, "B 站要求手机号验证或安全校验，网页端暂时无法继续；可稍后重试或用游客模式")
        if data.get("status") not in (None, 0):
            raise ApiError(401, str(data.get("message") or "B 站登录未完成"))
    else:
        messages = {
            -629: "B 站账号或密码错误",
            -105: "B 站验证码错误或已过期，请重新获取",
            -653: "B 站账号和密码不能为空",
            -662: "B 站登录提交超时，请重新获取验证码",
            -2001: "B 站登录参数不完整",
            -2100: "B 站要求先完成手机号或邮箱验证",
            2400: "B 站登录密钥已过期，请重新获取验证码",
            2406: "B 站极验校验失败，请重新获取验证码",
            86000: "B 站密码参数无效，请重新获取验证码",
        }
        raise ApiError(401, messages.get(code, "B 站登录失败：{}".format(payload.get("message") or "未知错误")))

    return _bili_profile_from_jar(jar)


def bili_web_sms_send(cid: str, tel: str, token: str, challenge: str, validate: str, seccode: str) -> dict:
    """Ask Bilibili to send a login SMS (Geetest is required by Bilibili)."""
    form = {
        "cid": cid,
        "tel": tel,
        "source": "main_web",
        "token": token,
        "challenge": challenge,
        "validate": validate,
        "seccode": seccode,
    }
    payload, _ = _bili_passport_request("/x/passport-login/web/sms/send", form=form)
    code = payload.get("code")
    if code == 0:
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        captcha_key = str(data.get("captcha_key") or "")
        if not captcha_key:
            raise ApiError(502, "B 站短信接口没有返回验证码 key")
        return {"captcha_key": captcha_key}
    messages = {
        -400: (400, "B 站短信参数错误，请检查手机号"),
        1002: (400, "手机号格式错误"),
        86203: (429, "短信发送次数已达上限，请稍后再试"),
        1003: (429, "验证码已发送，请等待 60 秒后再试"),
        1025: (403, "该手机号在 B 站存在封禁记录，无法用于登录或绑定"),
        2400: (401, "B 站登录密钥已过期，请重新获取验证码"),
        2406: (400, "B 站极验校验失败，请重新获取验证码"),
    }
    if code in messages:
        status, message = messages[code]
        raise ApiError(status, message)
    raise ApiError(502, "B 站短信接口暂时不可用（{}）".format(payload.get("message") or code))


def bili_web_sms_login(cid: str, tel: str, code: str, captcha_key: str) -> dict:
    """Finish Bilibili's web SMS login and read the real profile."""
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    form = {
        "cid": cid,
        "tel": tel,
        "code": code,
        "source": "main_web",
        "keep": "true",
        "captcha_key": captcha_key,
    }
    payload, _ = _bili_passport_request("/x/passport-login/web/login/sms", form=form, opener=opener)
    result_code = payload.get("code")
    if result_code != 0:
        messages = {
            -400: "B 站短信登录参数错误",
            1006: "短信验证码错误，请重新输入",
            1007: "短信验证码已过期，请重新获取",
            2400: "B 站登录密钥已过期，请重新获取验证码",
            2406: "B 站极验校验失败，请重新获取验证码",
        }
        raise ApiError(401, messages.get(result_code, "B 站短信登录失败：{}".format(payload.get("message") or "未知错误")))
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    if data.get("status") == 2:
        raise ApiError(403, "B 站要求手机号验证或安全校验，网页端暂时无法继续；可稍后重试或用游客模式")
    return _bili_profile_from_jar(jar)


def bili_web_qr_generate() -> dict:
    payload, _ = _bili_passport_request("/x/passport-login/web/qrcode/generate")
    if payload.get("code") != 0:
        raise ApiError(502, "B 站二维码接口暂时不可用")
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    url = str(data.get("url") or "")
    key = str(data.get("qrcode_key") or "")
    if not url or not key:
        raise ApiError(502, "B 站二维码接口没有返回完整参数")
    return {"url": url, "qrcode_key": key}


def bili_web_qr_poll(qrcode_key: str) -> dict:
    """Poll Bilibili's QR login.  Only a successful poll reads the profile."""
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    payload, _ = _bili_passport_request(
        "/x/passport-login/web/qrcode/poll?" + urlencode({"qrcode_key": qrcode_key}),
        opener=opener,
    )
    if payload.get("code") != 0:
        raise ApiError(502, "B 站二维码状态接口暂时不可用")
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    status = data.get("code")
    if status == 0:
        profile = _bili_profile_from_jar(jar)
        return {"status": "success", "bili": profile}
    if status == 86090:
        return {"status": "scanned"}
    if status == 86038:
        return {"status": "expired"}
    if status == 86101:
        return {"status": "pending"}
    return {"status": "error", "message": str(data.get("message") or "未知扫码状态")}


# --------------------------------------------------------------------------- #
# Input validation
# --------------------------------------------------------------------------- #
def required_str(body: dict, key: str, max_len: int, label: str) -> str:
    value = body.get(key)
    if not isinstance(value, str):
        raise ApiError(400, "缺少 {}（字符串）".format(label))
    value = value.strip()
    if not value:
        raise ApiError(400, "{} 不能为空".format(label))
    if len(value) > max_len:
        raise ApiError(400, "{} 过长（最多 {} 个字符）".format(label, max_len))
    if any(ord(ch) < 32 and ch not in "\t\n\r" for ch in value):
        raise ApiError(400, "{} 包含无效字符".format(label))
    return value


def optional_str(body: dict, key: str, max_len: int, label: str) -> str:
    value = body.get(key)
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ApiError(400, "{} 必须是字符串".format(label))
    value = value.strip()
    if len(value) > max_len:
        raise ApiError(400, "{} 过长（最多 {} 个字符）".format(label, max_len))
    if any(ord(ch) < 32 and ch not in "\t\n\r" for ch in value):
        raise ApiError(400, "{} 包含无效字符".format(label))
    return value


def normalize_mid(value) -> str:
    if isinstance(value, bool) or value is None or isinstance(value, (list, dict, float)):
        raise ApiError(400, "无效的 B 站 mid")
    if isinstance(value, int):
        mid = str(value)
    elif isinstance(value, str):
        mid = value.strip()
    else:
        raise ApiError(400, "无效的 B 站 mid")
    if not MID_RE.match(mid):
        raise ApiError(400, "无效的 B 站 mid")
    return mid


def normalize_level(value) -> int:
    if value is None or value == "":
        return 0
    if isinstance(value, bool):
        raise ApiError(400, "level 必须是 0-100 的整数")
    if isinstance(value, int):
        number = value
    elif isinstance(value, float) and value.is_integer():
        number = int(value)
    elif isinstance(value, str) and value.strip().isdigit():
        number = int(value.strip())
    else:
        raise ApiError(400, "level 必须是 0-100 的整数")
    if not 0 <= number <= 100:
        raise ApiError(400, "level 必须是 0-100 的整数")
    return number


def clean_toy_id(raw: str) -> str:
    toy_id = unquote(raw).strip()
    if (
        not toy_id
        or len(toy_id) > 128
        or "/" in toy_id
        or "\\" in toy_id
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in toy_id)
    ):
        raise ApiError(400, "无效的 toy_id")
    return toy_id


def parse_bili_payload(body: dict):
    mid = normalize_mid(body.get("mid"))
    uname = required_str(body, "uname", 80, "uname")
    face = optional_str(body, "face", 2048, "face")
    level = normalize_level(body.get("level"))
    return mid, uname, face, level


# --------------------------------------------------------------------------- #
# Storage: data is keyed by owner_key, never by local user rows
# --------------------------------------------------------------------------- #
SCHEMA = """
CREATE TABLE IF NOT EXISTS favorites (
    owner_key   TEXT NOT NULL,
    toy_id      TEXT NOT NULL,
    title       TEXT NOT NULL,
    url         TEXT NOT NULL,
    poster      TEXT NOT NULL DEFAULT '',
    category    TEXT NOT NULL DEFAULT '',
    author      TEXT NOT NULL DEFAULT '',
    version     INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (owner_key, toy_id)
);

CREATE TABLE IF NOT EXISTS cloud_saves (
    owner_key   TEXT NOT NULL,
    toy_id      TEXT NOT NULL,
    title       TEXT NOT NULL,
    data        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (owner_key, toy_id)
);

CREATE TABLE IF NOT EXISTS bili_links (
    mid         TEXT PRIMARY KEY,
    uname       TEXT NOT NULL,
    face        TEXT NOT NULL DEFAULT '',
    level       INTEGER NOT NULL DEFAULT 0,
    owner_key   TEXT NOT NULL,
    bili_token  TEXT NOT NULL UNIQUE,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bili_owner ON bili_links(owner_key);

-- Small cache of site users seen through /api/auth/me.  It lets a merged
-- Bilibili token return the email/nickname of the site account it now belongs
-- to (Toy Hub has no way to look a chat-app user up by id).  Not an account
-- table: there are no passwords, sessions or local email users here.
CREATE TABLE IF NOT EXISTS email_users (
    user_id     TEXT PRIMARY KEY,
    email       TEXT,
    nickname    TEXT,
    updated_at  TEXT NOT NULL
);
"""

LEGACY_TABLES = ("accounts", "sessions", "favorites", "cloud_saves", "bili_links", "email_users")


@contextmanager
def database():
    """Open a connection, commit on success, roll back on error, always close."""
    conn = sqlite3.connect(str(DB_PATH), timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 5000")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_storage() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with database() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        # A pre-SSO local database (user_id based) is not migrated: there was
        # no production deployment of that model.  Rebuild the schema instead.
        try:
            version = int(conn.execute("PRAGMA user_version").fetchone()[0])
        except (TypeError, ValueError):
            version = 0
        has_favorites = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'favorites'"
        ).fetchone()
        if version < SCHEMA_VERSION and has_favorites:
            columns = {row["name"] for row in conn.execute("PRAGMA table_info(favorites)").fetchall()}
            if "owner_key" not in columns:
                for table in LEGACY_TABLES:
                    conn.execute("DROP TABLE IF EXISTS " + table)
        conn.executescript(SCHEMA)
        favorite_columns = {row["name"] for row in conn.execute("PRAGMA table_info(favorites)").fetchall()}
        if "version" not in favorite_columns:
            conn.execute("ALTER TABLE favorites ADD COLUMN version INTEGER NOT NULL DEFAULT 0")
        conn.execute("PRAGMA user_version = {}".format(SCHEMA_VERSION))


def new_bili_token(conn) -> str:
    while True:
        token = secrets.token_urlsafe(32)
        if not conn.execute("SELECT 1 FROM bili_links WHERE bili_token = ?", (token,)).fetchone():
            return token


# --------------------------------------------------------------------------- #
# Identity helpers (SSO email user <-> owner_key "u:<id>", Bilibili <-> "b:<mid>")
# --------------------------------------------------------------------------- #
def public_chat_user(chat_user: dict) -> dict:
    """Pass through the chat-app user object, normalising nickname fields."""
    user = dict(chat_user)
    nickname = user.get("nickname")
    if not isinstance(nickname, str) or not nickname.strip():
        for candidate in (user.get("display_name"), user.get("username"), user.get("email")):
            if isinstance(candidate, str) and candidate.strip():
                nickname = candidate.split("@", 1)[0] if candidate == user.get("email") else candidate
                break
    if not isinstance(nickname, str) or not nickname.strip():
        nickname = "玩家"
    user["nickname"] = nickname.strip()
    user["display_name"] = user["nickname"]  # compatibility alias for older clients
    return user


def cache_email_user(conn, chat_user: dict) -> None:
    conn.execute(
        "INSERT INTO email_users (user_id, email, nickname, updated_at) VALUES (?, ?, ?, ?) "
        "ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, nickname = excluded.nickname, "
        "updated_at = excluded.updated_at",
        (
            str(chat_user.get("id")),
            chat_user.get("email") if isinstance(chat_user.get("email"), str) else None,
            chat_user.get("nickname") if isinstance(chat_user.get("nickname"), str) else None,
            now_iso(),
        ),
    )


def cached_email_user(conn, user_id: str) -> dict:
    row = conn.execute("SELECT * FROM email_users WHERE user_id = ?", (str(user_id),)).fetchone()
    nickname = row["nickname"] if row is not None else None
    return {
        "id": maybe_int(user_id),
        "email": row["email"] if row is not None else None,
        "nickname": nickname,
        "display_name": nickname,
    }


def public_bili(row) -> dict:
    return {
        "mid": row["mid"],
        "uname": row["uname"],
        "face": row["face"],
        "level": int(row["level"]),
        "created_at": row["created_at"],
    }


def bili_only_user(bili: dict) -> dict:
    return {
        "mid": bili["mid"],
        "uname": bili["uname"],
        "face": bili["face"],
        "level": bili["level"],
        "created_at": bili["created_at"],
        "display_name": bili["uname"],
    }


def fetch_sso_user(bearer_token: str = None, sso_cookie: str = None):
    """Validate credentials against chat-app's GET /api/auth/me.

    Returns the chat-app user dict, or None when the credential is invalid.
    Raises AuthUnavailable when the account centre cannot be reached / is down.
    """
    headers = {"Accept": "application/json"}
    if bearer_token:
        headers["Authorization"] = "Bearer " + bearer_token
    elif sso_cookie:
        headers["Cookie"] = "{}={}".format(SSO_COOKIE, sso_cookie)
    else:
        return None

    request = urllib.request.Request(AUTH_BASE + "/api/auth/me", headers=headers, method="GET")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=AUTH_TIMEOUT) as response:
            raw = response.read(512 * 1024)
    except urllib.error.HTTPError as exc:
        if exc.code in (400, 401, 403):
            return None
        raise AuthUnavailable("chat-app /api/auth/me returned HTTP {}".format(exc.code))
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise AuthUnavailable(str(exc))

    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise AuthUnavailable("chat-app returned invalid JSON")
    if not isinstance(payload, dict):
        raise AuthUnavailable("chat-app returned an unexpected payload")
    user = payload.get("user")
    if not isinstance(user, dict) or user.get("id") in (None, ""):
        raise AuthUnavailable("chat-app response has no user")
    return user


def merge_owner(conn, source_owner: str, target_owner: str) -> None:
    """Merge a standalone Bilibili identity into a site account, atomically.

    Rules (also documented in README.md / API.md):
      * favorites: union; on the same toy_id the site account (target) wins.
      * cloud saves: union; on the same toy_id the newer updated_at wins, a tie
        keeps the site account's save.
      * bili_links.owner_key moves to the target, so the existing bili_token now
        resolves to the site account.
    """
    conn.execute(
        """
        INSERT OR IGNORE INTO favorites
            (owner_key, toy_id, title, url, poster, category, author, created_at, updated_at)
        SELECT ?, toy_id, title, url, poster, category, author, created_at, updated_at
        FROM favorites WHERE owner_key = ?
        """,
        (target_owner, source_owner),
    )
    conn.execute("DELETE FROM favorites WHERE owner_key = ?", (source_owner,))

    conn.execute(
        """
        INSERT INTO cloud_saves (owner_key, toy_id, title, data, size, updated_at)
        SELECT ?, toy_id, title, data, size, updated_at FROM cloud_saves WHERE owner_key = ?
        ON CONFLICT(owner_key, toy_id) DO UPDATE SET
            title = excluded.title,
            data = excluded.data,
            size = excluded.size,
            updated_at = excluded.updated_at
        WHERE excluded.updated_at > cloud_saves.updated_at
        """,
        (target_owner, source_owner),
    )
    conn.execute("DELETE FROM cloud_saves WHERE owner_key = ?", (source_owner,))
    conn.execute("UPDATE bili_links SET owner_key = ? WHERE owner_key = ?", (target_owner, source_owner))


def owner_links(conn, owner_key: str) -> list:
    rows = conn.execute(
        "SELECT mid, uname, face, level, created_at FROM bili_links "
        "WHERE owner_key = ? ORDER BY created_at ASC, mid ASC",
        (owner_key,),
    ).fetchall()
    return [public_bili(row) for row in rows]


def owner_count(conn, table: str, owner_key: str) -> int:
    assert table in ("favorites", "cloud_saves")
    return int(conn.execute("SELECT COUNT(*) AS n FROM " + table + " WHERE owner_key = ?", (owner_key,)).fetchone()["n"])


# --------------------------------------------------------------------------- #
# Support configuration
# --------------------------------------------------------------------------- #
def load_support() -> dict:
    support = dict(DEFAULT_SUPPORT)
    try:
        if SUPPORT_PATH.is_file():
            raw = json.loads(SUPPORT_PATH.read_text(encoding="utf-8-sig"))
            if isinstance(raw, dict):
                for key in support:
                    value = raw.get(key)
                    if isinstance(value, str) and value.strip():
                        support[key] = value.strip()[:1000]
    except (OSError, ValueError, UnicodeError) as exc:
        sys.stderr.write("[toyhub] warning: cannot read {}: {}\n".format(SUPPORT_PATH, exc))
    return support


# --------------------------------------------------------------------------- #
# HTTP handler
# --------------------------------------------------------------------------- #
CSP = (
    "default-src 'self'; img-src 'self' data: https: http:; "
    "style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; "
    "font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; "
    "frame-ancestors 'none'"
)
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
}


class ToyHubHandler(BaseHTTPRequestHandler):
    server_version = "BiliToyHub/" + VERSION
    protocol_version = "HTTP/1.1"
    sys_version = ""

    # ---- plumbing --------------------------------------------------------- #
    def log_message(self, fmt, *args):  # keep access logs short and on stderr
        sys.stderr.write("[toyhub] {} {}\n".format(self.address_string(), fmt % args))

    def _security_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")

    def _cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")

    def _send_json(self, status: int, payload, extra_headers=None):
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self._cors_headers()
        self._security_headers()
        if self.close_connection:
            self.send_header("Connection", "close")
        for key, value in extra_headers or []:
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True

    def _send_plain(self, status: int, text: str, extra_headers=None):
        data = (text + "\n").encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self._security_headers()
        if self.close_connection:
            self.send_header("Connection", "close")
        for key, value in extra_headers or []:
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors_headers()
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Bili-Token")
        self.send_header("Access-Control-Max-Age", "86400")
        self._security_headers()
        self.end_headers()

    def do_GET(self):
        self._handle("GET")

    def do_HEAD(self):
        self._handle("HEAD")

    def do_POST(self):
        self._handle("POST")

    def do_PUT(self):
        self._handle("PUT")

    def do_DELETE(self):
        self._handle("DELETE")

    def _handle(self, method: str):
        path = self.path.split("?", 1)[0]
        try:
            if path == "/api" or path.startswith("/api/"):
                api_method = "GET" if method == "HEAD" else method
                try:
                    self._handle_api(api_method, path)
                except ApiError as exc:
                    self._send_json(exc.status, {"ok": False, "error": exc.message})
            elif path == "/play" or path.startswith("/play/"):
                if method in ("GET", "HEAD"):
                    self._serve_play(path, head=(method == "HEAD"))
                else:
                    self._send_plain(405, "Method Not Allowed", extra_headers=[("Allow", "GET, HEAD")])
            else:
                if method in ("GET", "HEAD"):
                    self._serve_static(path, head=(method == "HEAD"))
                else:
                    self._send_plain(405, "Method Not Allowed", extra_headers=[("Allow", "GET, HEAD")])
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
        except Exception:  # never leak a stack trace or DB detail to the client
            traceback.print_exc()
            self.close_connection = True
            try:
                self._send_json(500, {"ok": False, "error": "服务器内部错误"})
            except Exception:
                pass

    # ---- request helpers -------------------------------------------------- #
    def _read_json_body(self):
        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length) if raw_length is not None else 0
        except ValueError:
            raise ApiError(400, "无效的 Content-Length")
        if length < 0:
            raise ApiError(400, "无效的 Content-Length")
        if length > MAX_BODY_BYTES:
            self.close_connection = True
            raise ApiError(413, "请求体过大")
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ApiError(400, "请求体必须是合法的 JSON")

    def _json_body_object(self) -> dict:
        body = self._read_json_body()
        if not isinstance(body, dict):
            raise ApiError(400, "请求体必须是 JSON 对象")
        return body

    def _bearer_token(self):
        authz = self.headers.get("Authorization")
        if authz:
            parts = authz.strip().split(None, 1)
            if len(parts) == 2 and parts[0].lower() == "bearer" and parts[1].strip():
                return parts[1].strip()
        return None

    def _x_bili_token(self):
        value = self.headers.get("X-Bili-Token")
        return value.strip() if value and value.strip() else None

    def _sso_cookie(self):
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        try:
            jar = SimpleCookie()
            jar.load(raw)
        except CookieError:
            return None
        morsel = jar.get(SSO_COOKIE)
        return morsel.value if morsel and morsel.value else None

    def _bili_cookie(self):
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        try:
            jar = SimpleCookie()
            jar.load(raw)
        except CookieError:
            return None
        morsel = jar.get(WEB_BILI_COOKIE)
        return morsel.value if morsel and morsel.value else None

    def _bili_auth(self, conn, link, via: str) -> dict:
        owner_key = link["owner_key"]
        bili = public_bili(link)
        if is_bili_owner(owner_key):
            return {
                "owner_key": owner_key,
                "kind": "bili",
                "user": bili_only_user(bili),
                "via": via,
                "email_auth": False,
                "bili": bili,
                "chat_user": None,
            }
        # Merged link: the owning identity is the site account.
        return {
            "owner_key": owner_key,
            "kind": "email",
            "user": cached_email_user(conn, owner_id(owner_key)),
            "via": via,
            "email_auth": False,
            "bili": bili,
            "chat_user": None,
        }

    def _email_auth(self, conn, chat_user: dict, via: str, cache: bool = True) -> dict:
        cache_email_user(conn, chat_user)
        owner_key = "u:{}".format(chat_user.get("id"))
        return {
            "owner_key": owner_key,
            "kind": "email",
            "user": public_chat_user(chat_user),
            "via": via,
            "email_auth": True,
            "bili": None,
            "chat_user": chat_user,
        }

    def _authenticate(self, conn, require_site_auth: bool = False) -> dict:
        """Resolve the request identity.

        Order: Bearer (Toy Hub bili token first, then chat-app SSO) -> X-Bili-Token
        -> skylin_sso cookie.  `require_site_auth` rejects Bili-token callers
        (used for binding / unbinding Bilibili accounts).
        """
        # A merged browser session carries both the site cookie and our
        # Bilibili web cookie.  For operations that require a real site
        # session (bind / unbind), prefer a valid site cookie over the
        # Bilibili cookie.  A Bilibili-only token (no site cookie) still gets
        # the documented 403 below.
        if require_site_auth:
            cookie = self._sso_cookie()
            if cookie:
                try:
                    site_user = fetch_sso_user(sso_cookie=cookie)
                except AuthUnavailable:
                    raise ApiError(503, "站点账户服务暂不可用，请稍后重试")
                if site_user is not None:
                    return self._email_auth(conn, site_user, via="sso_cookie")

        bearer = self._bearer_token()
        if bearer:
            link = conn.execute("SELECT * FROM bili_links WHERE bili_token = ?", (bearer,)).fetchone()
            if link is not None:
                if require_site_auth:
                    raise ApiError(403, "此操作需要使用站点账号登录，B 站令牌不能绑定或解绑")
                return self._bili_auth(conn, link, via="bili_token")
            try:
                chat_user = fetch_sso_user(bearer_token=bearer)
            except AuthUnavailable:
                raise ApiError(503, "站点账户服务暂不可用，请稍后重试")
            if chat_user is None:
                raise ApiError(401, "未登录、登录已过期或令牌无效")
            return self._email_auth(conn, chat_user, via="sso_bearer")

        xbt = self._x_bili_token()
        if xbt:
            link = conn.execute("SELECT * FROM bili_links WHERE bili_token = ?", (xbt,)).fetchone()
            if link is None:
                raise ApiError(401, "B 站令牌无效或已解绑")
            if require_site_auth:
                raise ApiError(403, "此操作需要使用站点账号登录，B 站令牌不能绑定或解绑")
            return self._bili_auth(conn, link, via="bili_token")

        bili_cookie = self._bili_cookie()
        if bili_cookie:
            link = conn.execute("SELECT * FROM bili_links WHERE bili_token = ?", (bili_cookie,)).fetchone()
            if link is not None:
                if require_site_auth:
                    raise ApiError(403, "此操作需要使用站点账号登录，B 站令牌不能绑定或解绑")
                return self._bili_auth(conn, link, via="bili_cookie")

        cookie = self._sso_cookie()
        if cookie:
            try:
                chat_user = fetch_sso_user(sso_cookie=cookie)
            except AuthUnavailable:
                raise ApiError(503, "站点账户服务暂不可用，请稍后重试")
            if chat_user is None:
                raise ApiError(401, "未登录、登录已过期或令牌无效")
            return self._email_auth(conn, chat_user, via="sso_cookie")

        raise ApiError(401, "未登录或缺少认证凭证")

    def _me_payload(self, conn, auth: dict) -> dict:
        owner_key = auth["owner_key"]
        return {
            "ok": True,
            "auth_kind": auth["kind"],
            "via": auth["via"],
            "owner_key": owner_key,
            "user": auth["user"],
            "bili": auth.get("bili"),
            "bili_links": owner_links(conn, owner_key),
            "favorites_count": owner_count(conn, "favorites", owner_key),
            "cloud_count": owner_count(conn, "cloud_saves", owner_key),
        }

    def _require_method(self, method: str, allowed):
        if method not in allowed:
            raise ApiError(405, "Method Not Allowed")

    # ---- static files ----------------------------------------------------- #
    def _serve_static(self, path: str, head: bool = False):
        rel = unquote(path)
        if rel in ("", "/"):
            rel = "index.html"
        rel = rel.lstrip("/")
        try:
            target = (WEB_DIR / rel).resolve()
            relative = target.relative_to(WEB_DIR)
        except (ValueError, OSError):
            self._send_plain(404, "Not Found")
            return
        if any(part.startswith(".") for part in relative.parts) or not target.is_file():
            self._send_plain(404, "Not Found")
            return
        try:
            data = target.read_bytes()
        except OSError:
            self._send_plain(404, "Not Found")
            return

        content_type = MIME_TYPES.get(target.suffix.lower(), "application/octet-stream")
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        if target.suffix.lower() == ".html":
            self.send_header(
                "Content-Security-Policy",
                BILI_LOGIN_CSP if target.name == "bili-login.html" else CSP,
            )
        self._security_headers()
        self.end_headers()
        if not head:
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True

    # ---- web-native Toy runner ------------------------------------------- #
    def _serve_play_file(self, name: str, head: bool):
        content_type = PLAY_SHIM_FILES.get(name)
        target = (WEB_DIR / name).resolve()
        if content_type is None or target.parent != WEB_DIR or not target.is_file():
            self._send_plain(404, "Not Found")
            return
        try:
            data = target.read_bytes()
        except OSError:
            self._send_plain(404, "Not Found")
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self._security_headers()
        self.end_headers()
        if not head:
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True

    def _play_html(self, raw: bytes, slug: str, toy_id: str, version: int, route_source: str = "") -> bytes:
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            text = raw.decode("utf-8", "replace")

        # The official SDK talks to Bilibili's host bridge and would overwrite
        # our adapter.  Remove it and inject our runtime as early as possible.
        text = re.sub(
            r"<script\b[^>]*\bsrc\s*=\s*[\"'][^\"']*toy-sdk\.js[^\"']*[\"'][^>]*>\s*</script>",
            "",
            text,
            flags=re.IGNORECASE,
        )
        # The inner page normally lives in Bilibili's outer frame.  If it is
        # loaded at the top level it redirects itself back to bilibili.com.
        # Our shell embeds it in a same-origin iframe, but strip the redirect
        # as well so opening a runner URL directly can never bounce the player
        # out of our launcher.
        text = re.sub(
            r"<script\b[^>]*>\s*if\s*\(\s*window\.self\s*===\s*window\.top\s*\)\s*\{[^<]*?"
            r"window\.location\.replace\([^)]*\)[^<]*?\}\s*</script>",
            "",
            text,
            flags=re.IGNORECASE | re.DOTALL,
        )
        detail = toy_detail(str(toy_id))
        user = detail.get("user_info") if isinstance(detail.get("user_info"), dict) else {}
        meta = {
            "toyId": str(toy_id),
            "slug": slug,
            "version": version,
            "title": str(detail.get("title") or ""),
            "authorMid": int(user.get("mid") or 0),
            "authorName": str(user.get("name") or ""),
            "authorFace": str(user.get("face") or ""),
            "url": str(detail.get("url") or ""),
            "posterUrl": str(detail.get("poster_url") or ""),
            "category": str(detail.get("category") or ""),
            "source": route_source or "versioned",
        }
        meta_json = json.dumps(meta, ensure_ascii=False).replace("</", "<\\/")
        boot = (
            "<script>"
            "window.__TOY_META__=Object.assign(window.__TOY_META__||{},"
            + json.dumps({"toy_id": meta["toyId"], "author_mid": meta["authorMid"]}).replace("</", "<\\/")
            + ");window.__TOY_EXTRA__=Object.assign(window.__TOY_EXTRA__||{},"
            + json.dumps({"toy_id": meta["toyId"]}).replace("</", "<\\/")
            + ");window.__TOY_WEB__="
            + meta_json
            + ";</script>"
            + '<script src="./__toyhub/play-shim.js?v={}"></script>'.format(PLAY_SHIM_VERSION)
        )
        head_match = re.search(r"<head\b[^>]*>", text, flags=re.IGNORECASE)
        if head_match:
            text = text[:head_match.end()] + boot + text[head_match.end():]
        else:
            text = boot + text
        # Ensure a mobile viewport even for older Toy pages.
        if not re.search(r"<meta\b[^>]*\bname\s*=\s*[\"']viewport[\"']", text, flags=re.IGNORECASE):
            text = text.replace(
                "<head>",
                '<head><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
                1,
            )
        return text.encode("utf-8")

    def _play_shell(self, slug: str, toy_id: str, version: int, query: str) -> bytes:
        detail = toy_detail(str(toy_id))
        title = str(detail.get("title") or "Toy")
        src = "./index.html" + (("?" + query) if query else "")
        document = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>{title} · Toy Hub</title>
<style>
html,body{{margin:0;padding:0;height:100%;background:#0d0d0f;overflow:hidden}}
iframe{{position:relative;z-index:1;display:block;width:100%;height:100%;height:100dvh;border:0;background:transparent}}
.loading{{position:fixed;z-index:0;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;
gap:12px;color:#f3eed9;background:#0d0d0f;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}}
.loading[hidden]{{display:none}}
.loading__ring{{width:34px;height:34px;border-radius:50%;border:2px solid rgba(243,238,217,.22);
border-top-color:#f3eed9;animation:spin .9s linear infinite}}
.loading__hint{{min-height:18px;color:rgba(243,238,217,.62);font-size:12px}}
@keyframes spin{{to{{transform:rotate(360deg)}}}}
</style></head><body>
<div class="loading" id="toy-loading" role="status" aria-live="polite">
<span class="loading__ring" aria-hidden="true"></span>
<span>正在载入 Toy…</span>
<span class="loading__hint" id="toy-loading-hint"></span>
</div>
<iframe id="toy-frame" src="{src}"
 sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox allow-modals allow-pointer-lock allow-top-navigation-by-user-activation"
 allow="autoplay; camera; microphone; fullscreen; gyroscope; accelerometer; magnetometer; gamepad; clipboard-read; clipboard-write"
 referrerpolicy="no-referrer" allowfullscreen></iframe>
<script src="./__toyhub/play-shell.js"></script>
</body></html>""".format(title=html.escape(title), src=html.escape(src, quote=True))
        return document.encode("utf-8")

    def _serve_play_unavailable(self, slug: str, toy_id: str, version: int, head: bool = False):
        outer = "https://www.bilibili.com/toy/" + quote(slug, safe="") + "/index.html"
        document = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Toy 暂时无法在网页启动器运行 · Toy Hub</title>
<style>
html,body{{margin:0;min-height:100%;background:#f3eed9;color:#141210;
font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}}
.wrap{{max-width:580px;margin:0 auto;padding:56px 22px}}
.card{{padding:28px;border:1px solid rgba(20,18,16,.18);border-radius:16px;background:#fffdf4;
box-shadow:0 20px 60px rgba(20,18,16,.12)}}
.eyebrow{{margin:0 0 8px;font-size:11px;letter-spacing:.16em;color:rgba(20,18,16,.58)}}
h1{{margin:0 0 12px;font:600 28px/1.2 Georgia,"Songti SC",serif}}
p{{margin:0 0 12px;color:rgba(20,18,16,.72)}}
.actions{{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}}
a{{display:inline-flex;align-items:center;border:1px solid #141210;border-radius:999px;padding:10px 16px;
text-decoration:none;font-weight:600;font-size:14px}}
.primary{{background:#141210;color:#f8f3df}}
.ghost{{color:#141210;border-color:rgba(20,18,16,.22)}}
code{{font-size:12px;color:rgba(20,18,16,.55)}}
</style></head><body><div class="wrap"><div class="card">
<p class="eyebrow">WEB LAUNCHER · UNAVAILABLE</p>
<h1>这个 Toy 暂时无法在网页启动器运行</h1>
<p>B 站没有向未登录请求提供这个作品的网页内容（可能是登录 / 水印限制，或作品没有公开的网页入口）。Toy Hub 不会伪造 B 站登录态来读取受限内容。</p>
<p>可以点「在 B 站打开」登录 B 站后游玩；也可以返回 Toy 广场选择其他作品。</p>
<div class="actions"><a class="primary" href="{outer}" target="_blank" rel="noopener noreferrer">在 B 站打开</a>
<a class="ghost" href="../../">返回 Toy 广场</a></div>
<p><code>Toy {toy_id} · v{version} · {slug}</code></p>
</div></div></body></html>""".format(
            outer=html.escape(outer, quote=True),
            toy_id=html.escape(str(toy_id)),
            version=int(version),
            slug=html.escape(slug),
        )
        data = document.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if not head:
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True

    def _serve_play(self, path: str, head: bool = False):
        decoded = unquote(path)
        if "\\" in decoded or any(ord(ch) < 32 or ord(ch) == 127 for ch in decoded):
            self._send_plain(404, "Not Found")
            return
        match = PLAY_PATH_RE.match(decoded)
        if not match:
            self._send_plain(404, "Not Found")
            return
        slug, toy_id, version_text, rest = match.groups()
        version = int(version_text)
        if slug in (".", "..") or rest is None:
            if rest is None:
                # Relative assets need the trailing slash.
                self.send_response(308)
                self.send_header("Location", path + "/")
                self.send_header("Content-Length", "0")
                self._security_headers()
                self.end_headers()
                return
            self._send_plain(404, "Not Found")
            return
        rel = rest[1:]
        if rel.startswith("__toyhub/"):
            self._serve_play_file(rel[len("__toyhub/"):], head)
            return

        if not rel:
            shell = self._play_shell(slug, str(toy_id), version, urlsplit(self.path).query)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(shell)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", "default-src 'self'; frame-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Frame-Options", "SAMEORIGIN")
            self.end_headers()
            if not head:
                try:
                    self.wfile.write(shell)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.close_connection = True
            return

        segments = rel.split("/")
        if any(segment in ("", ".", "..") for segment in segments):
            self._send_plain(404, "Not Found")
            return
        is_html_request = segments[-1].lower() in ("index.html", "index.htm") or any(
            segment.lower().endswith((".html", ".htm")) for segment in segments
        )
        route = resolve_play_route(slug, str(toy_id), version, force=is_html_request)
        if route is None:
            if is_html_request:
                self._serve_play_unavailable(slug, str(toy_id), version, head=head)
            else:
                self._send_plain(404, "Toy 资源不存在")
            return
        route_prefix = str(route.get("prefix") or "")
        route_source = str(route.get("source") or "")
        if not route_prefix.startswith("/toy/") or "\\" in route_prefix or ".." in route_prefix.split("/"):
            if is_html_request:
                self._serve_play_unavailable(slug, str(toy_id), version, head=head)
            else:
                self._send_plain(404, "Toy 资源不存在")
            return
        upstream_rel = route_prefix + "/".join(quote(segment, safe="") for segment in segments)
        query = urlsplit(self.path).query
        upstream = PLAY_BASE + upstream_rel + (("?" + query) if query else "")
        request = urllib.request.Request(
            upstream,
            headers={
                "User-Agent": BILI_USER_AGENT,
                "Referer": "https://www.bilibili.com/",
                "Accept": "*/*",
                "Accept-Encoding": "gzip",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=PLAY_UPSTREAM_TIMEOUT) as response:
                raw = response.read(PLAY_MAX_BYTES + 1)
                upstream_type = response.headers.get("Content-Type") or ""
                upstream_encoding = (response.headers.get("Content-Encoding") or "").strip().lower()
                upstream_status = response.status
        except urllib.error.HTTPError as exc:
            if exc.code in (404, 410):
                if is_html_request:
                    self._serve_play_unavailable(slug, str(toy_id), version, head=head)
                else:
                    self._send_plain(404, "Toy 资源不存在")
            else:
                self._send_plain(502, "Toy 资源暂时无法读取")
            return
        except (urllib.error.URLError, TimeoutError, OSError):
            self._send_plain(502, "无法连接 Toy 资源服务，请稍后再试")
            return
        if len(raw) > PLAY_MAX_BYTES:
            self._send_plain(502, "Toy 资源过大")
            return
        client_accepts_gzip = "gzip" in (self.headers.get("Accept-Encoding") or "").lower()
        pass_through_gzip = (
            not is_html_request
            and client_accepts_gzip
            and upstream_encoding in ("gzip", "x-gzip")
        )
        content_encoding = "gzip" if pass_through_gzip else ""
        if pass_through_gzip:
            pass  # keep Bilibili's compressed bytes; re-compressing would waste CPU
        elif upstream_encoding in ("gzip", "x-gzip"):
            try:
                raw = gzip.decompress(raw)
            except OSError:
                self._send_plain(502, "Toy 资源解压失败")
                return
        elif upstream_encoding == "deflate":
            try:
                raw = zlib.decompress(raw)
            except zlib.error:
                self._send_plain(502, "Toy 资源解压失败")
                return
        elif upstream_encoding and upstream_encoding != "identity":
            self._send_plain(502, "Toy 资源使用了无法处理的压缩格式")
            return
        if len(raw) > PLAY_MAX_BYTES:
            self._send_plain(502, "Toy 资源过大")
            return
        if upstream_status != 200:
            if is_html_request:
                self._serve_play_unavailable(slug, str(toy_id), version, head=head)
            else:
                self._send_plain(502, "Toy 资源服务返回了错误")
            return

        is_html = is_html_request
        if is_html:
            raw = self._play_html(raw, slug, str(toy_id), version, route_source)
            content_type = "text/html; charset=utf-8"
        else:
            content_type = upstream_type or "application/octet-stream"

        binary_compressible = segments[-1].lower().endswith((".hdr", ".gltf", ".wasm"))
        compressible = is_html or binary_compressible or content_type.lower().startswith(
            ("text/", "application/javascript", "application/json", "image/svg+xml")
        )
        if not content_encoding and compressible and len(raw) >= 512 and client_accepts_gzip:
            compressed = gzip.compress(raw, compresslevel=6)
            if len(compressed) < len(raw):
                raw = compressed
                content_encoding = "gzip"

        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header(
            "Cache-Control",
            "no-store" if is_html else play_asset_cache_control(segments[-1]),
        )
        if content_encoding:
            self.send_header("Content-Encoding", content_encoding)
        self.send_header("Vary", "Accept-Encoding")
        if is_html:
            self.send_header("Content-Security-Policy", PLAY_CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.end_headers()
        if not head:
            try:
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True

    # ---- API routing ------------------------------------------------------ #
    def _handle_api(self, method: str, path: str):
        if path == "/api/health":
            self._require_method(method, ("GET",))
            return self._api_health()
        if path == "/api/stats":
            self._require_method(method, ("GET",))
            return self._api_stats()
        if path == "/api/support":
            self._require_method(method, ("GET",))
            return self._api_support()
        if path == "/api/toys":
            self._require_method(method, ("GET",))
            return self._api_toys()

        # Site-wide register / login / logout live in chat-app at the site-root
        # /api/auth/*; Toy Hub only exposes its unified identity endpoint.
        if path == "/api/auth/me":
            self._require_method(method, ("GET",))
            return self._api_me()

        if path == "/api/favorites":
            self._require_method(method, ("GET",))
            return self._api_favorites_list()
        if path.startswith("/api/favorites/"):
            raw_id = path[len("/api/favorites/"):]
            if method == "PUT":
                return self._api_favorite_put(raw_id)
            if method == "DELETE":
                return self._api_favorite_delete(raw_id)
            raise ApiError(405, "Method Not Allowed")

        if path == "/api/cloud":
            self._require_method(method, ("GET",))
            return self._api_cloud_list()
        if path.startswith("/api/cloud/"):
            raw_id = path[len("/api/cloud/"):]
            if method == "GET":
                return self._api_cloud_get(raw_id)
            if method == "PUT":
                return self._api_cloud_put(raw_id)
            if method == "DELETE":
                return self._api_cloud_delete(raw_id)
            raise ApiError(405, "Method Not Allowed")

        if path == "/api/bili/login":
            self._require_method(method, ("POST",))
            return self._api_bili_login()
        if path == "/api/bili/web/captcha":
            self._require_method(method, ("GET",))
            return self._api_bili_web_captcha()
        if path == "/api/bili/web/login":
            self._require_method(method, ("POST",))
            return self._api_bili_web_login()
        if path == "/api/bili/web/sms/send":
            self._require_method(method, ("POST",))
            return self._api_bili_web_sms_send()
        if path == "/api/bili/web/sms/login":
            self._require_method(method, ("POST",))
            return self._api_bili_web_sms_login()
        if path == "/api/bili/web/qrcode":
            self._require_method(method, ("GET",))
            return self._api_bili_web_qr_generate()
        if path == "/api/bili/web/qrcode/poll":
            self._require_method(method, ("GET",))
            return self._api_bili_web_qr_poll()
        if path == "/api/bili/web/logout":
            self._require_method(method, ("POST",))
            return self._api_bili_web_logout()
        if path == "/api/bili/link":
            self._require_method(method, ("POST",))
            return self._api_bili_link()
        if path.startswith("/api/bili/link/"):
            raw_id = path[len("/api/bili/link/"):]
            self._require_method(method, ("DELETE",))
            return self._api_bili_unlink(raw_id)

        raise ApiError(404, "接口不存在")

    # ---- public endpoints -------------------------------------------------- #
    def _api_health(self):
        self._send_json(200, {"ok": True, "name": APP_NAME, "version": VERSION, "time": now_iso()})

    def _api_stats(self):
        with database() as conn:
            email_users = int(conn.execute("SELECT COUNT(*) AS n FROM email_users").fetchone()["n"])
            bili_only = int(
                conn.execute("SELECT COUNT(*) AS n FROM bili_links WHERE owner_key LIKE 'b:%'").fetchone()["n"]
            )
            favorites = int(conn.execute("SELECT COUNT(*) AS n FROM favorites").fetchone()["n"])
            cloud_saves = int(conn.execute("SELECT COUNT(*) AS n FROM cloud_saves").fetchone()["n"])
            bili_links = int(conn.execute("SELECT COUNT(*) AS n FROM bili_links").fetchone()["n"])
        # `users` = site accounts seen so far (cached from SSO) + standalone
        # Bilibili identities.  Toy Hub has no local account table.
        self._send_json(
            200,
            {
                "ok": True,
                "users": email_users + bili_only,
                "favorites": favorites,
                "cloud_saves": cloud_saves,
                "bili_links": bili_links,
            },
        )

    def _api_support(self):
        self._send_json(200, {"ok": True, **load_support()})

    def _api_bili_web_captcha(self):
        self._send_json(200, {"ok": True, **bili_web_captcha()})

    def _api_bili_web_logout(self):
        cookie = "{}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax".format(WEB_BILI_COOKIE)
        self._send_json(200, {"ok": True}, extra_headers=[("Set-Cookie", cookie)])

    def _complete_web_bili_login(self, bili: dict):
        """Persist a real Bilibili profile and return (payload, Set-Cookie)."""
        mid = normalize_mid(bili.get("mid"))
        uname = required_str(bili, "uname", 80, "B 站昵称")
        face = optional_str(bili, "face", 2048, "头像")
        level = normalize_level(bili.get("level"))

        # If a real site account is signed in, bind/merge this Bilibili identity
        # into it (same rules as the explicit bind endpoint).  Otherwise keep a
        # standalone Bilibili identity.
        target_owner = "b:" + mid
        site_user = None
        site_cookie = self._sso_cookie()
        if site_cookie:
            try:
                site_user = fetch_sso_user(sso_cookie=site_cookie)
            except AuthUnavailable:
                site_user = None
            if site_user is not None and site_user.get("id") not in (None, ""):
                target_owner = "u:{}".format(site_user.get("id"))

        with database() as conn:
            now = now_iso()
            link = conn.execute("SELECT * FROM bili_links WHERE mid = ?", (mid,)).fetchone()
            if link is not None:
                owner = link["owner_key"]
                token_value = link["bili_token"]
                created_at = link["created_at"]
                if target_owner != owner and target_owner.startswith("u:") and is_bili_owner(owner):
                    merge_owner(conn, owner, target_owner)
                    owner = target_owner
                elif target_owner != owner and target_owner.startswith("u:") and not is_bili_owner(owner):
                    raise ApiError(409, "该 B 站账号已绑定其他站点账号，无法在网页登录时合并")
                conn.execute(
                    "UPDATE bili_links SET uname = ?, face = ?, level = ?, updated_at = ? WHERE mid = ?",
                    (uname, face, level, now, mid),
                )
            else:
                token_value = new_bili_token(conn)
                owner = target_owner
                conn.execute(
                    "INSERT INTO bili_links (mid, uname, face, level, owner_key, bili_token, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (mid, uname, face, level, owner, token_value, now, now),
                )
                created_at = now
            if owner.startswith("u:"):
                # Cache the site account so a later B-token-only request can
                # still return the merged display profile.
                if isinstance(site_user, dict):
                    cache_email_user(conn, site_user)
            bili_public = {"mid": mid, "uname": uname, "face": face, "level": level, "created_at": created_at}
            kind = "bili" if is_bili_owner(owner) else "email"

        cookie = "{}={}; Path=/; Max-Age=15552000; HttpOnly; SameSite=Lax".format(WEB_BILI_COOKIE, token_value)
        return {
            "ok": True,
            "auth_kind": kind,
            "owner_key": owner,
            "bili": bili_public,
        }, cookie

    def _web_phone_fields(self, body: dict):
        cid_value = body.get("cid", 1)
        if isinstance(cid_value, bool):
            raise ApiError(400, "无效的国际冠字码")
        try:
            cid = int(cid_value)
        except (TypeError, ValueError):
            raise ApiError(400, "无效的国际冠字码")
        if cid < 1 or cid > 999:
            raise ApiError(400, "无效的国际冠字码")
        tel = body.get("tel")
        if not isinstance(tel, str):
            raise ApiError(400, "请输入手机号")
        tel = re.sub(r"[\s-]+", "", tel)
        if not re.fullmatch(r"[0-9]{4,20}", tel):
            raise ApiError(400, "手机号格式不正确")
        return str(cid), tel

    def _api_bili_web_login(self):
        """Optional Bilibili password login for the web launcher.

        The password is encrypted and submitted to Bilibili's passport in this
        request; neither the password nor Bilibili's SESSDATA cookie is stored.
        We keep only the public profile and issue Toy Hub's own session cookie.
        """
        body = self._json_body_object()
        username = required_str(body, "username", 255, "B 站账号")
        password = body.get("password")
        if not isinstance(password, str) or not password or len(password) > 255:
            raise ApiError(400, "请输入 B 站密码")
        token = required_str(body, "token", 256, "验证码 token")
        challenge = required_str(body, "challenge", 256, "极验 challenge")
        validate = required_str(body, "validate", 256, "极验 validate")
        seccode = required_str(body, "seccode", 300, "极验 seccode")
        bili = bili_web_login(username, password, token, challenge, validate, seccode)
        payload, cookie = self._complete_web_bili_login(bili)
        self._send_json(200, payload, extra_headers=[("Set-Cookie", cookie)])

    def _api_bili_web_sms_send(self):
        body = self._json_body_object()
        cid, tel = self._web_phone_fields(body)
        token = required_str(body, "token", 256, "验证码 token")
        challenge = required_str(body, "challenge", 256, "极验 challenge")
        validate = required_str(body, "validate", 256, "极验 validate")
        seccode = required_str(body, "seccode", 300, "极验 seccode")
        result = bili_web_sms_send(cid, tel, token, challenge, validate, seccode)
        self._send_json(200, {"ok": True, "captcha_key": result["captcha_key"]})

    def _api_bili_web_sms_login(self):
        body = self._json_body_object()
        cid, tel = self._web_phone_fields(body)
        code_value = body.get("code")
        if isinstance(code_value, int) and not isinstance(code_value, bool):
            code = str(code_value)
        else:
            code = required_str(body, "code", 16, "短信验证码")
        code = code.strip()
        if not re.fullmatch(r"[0-9]{4,8}", code):
            raise ApiError(400, "短信验证码格式不正确")
        captcha_key = required_str(body, "captcha_key", 256, "短信登录 key")
        bili = bili_web_sms_login(cid, tel, code, captcha_key)
        payload, cookie = self._complete_web_bili_login(bili)
        self._send_json(200, payload, extra_headers=[("Set-Cookie", cookie)])

    def _api_bili_web_qr_generate(self):
        self._send_json(200, {"ok": True, **bili_web_qr_generate()})

    def _api_bili_web_qr_poll(self):
        query = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
        key = (query.get("qrcode_key") or [""])[0].strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", key):
            raise ApiError(400, "无效的二维码 key")
        result = bili_web_qr_poll(key)
        if result.get("status") == "success":
            payload, cookie = self._complete_web_bili_login(result["bili"])
            payload["status"] = "success"
            self._send_json(200, payload, extra_headers=[("Set-Cookie", cookie)])
            return
        self._send_json(200, {"ok": True, **result})

    def _api_toys(self):
        """Public, read-only Toy plaza proxy (keeps Bilibili CORS off the browser)."""
        query = parse_qs(urlsplit(self.path).query, keep_blank_values=True)

        def first(name: str, default: str = "") -> str:
            values = query.get(name)
            return values[0].strip() if values else default

        def bounded_int(value: str, default: int, low: int, high: int) -> int:
            try:
                number = int(value)
            except (TypeError, ValueError):
                number = default
            return max(low, min(high, number))

        mode = first("mode", "category").lower() or "category"
        if mode not in ("category", "search", "recommend", "weekly"):
            raise ApiError(400, "无效的 Toy 广场模式")
        page = bounded_int(first("page", "1"), 1, 1, 1000)
        page_size = bounded_int(
            first("page_size", str(TOY_PAGE_SIZE_DEFAULT)), TOY_PAGE_SIZE_DEFAULT, 1, TOY_PAGE_SIZE_MAX
        )
        category = "ALL"
        keyword = ""
        if mode == "category":
            category = first("category", "ALL").upper() or "ALL"
            if category not in TOY_CATEGORIES:
                raise ApiError(400, "无效的 Toy 分类")
        elif mode == "search":
            keyword = first("keyword", "")
            if not keyword:
                raise ApiError(400, "请输入搜索关键词")
            if len(keyword) > TOY_SEARCH_MAX:
                raise ApiError(400, "搜索关键词过长")

        if mode == "category":
            upstream = "/x/toy/plaza/category?" + urlencode(
                {"category": category, "pn": page, "ps": page_size}
            )
        elif mode == "search":
            upstream = "/x/toy/plaza/search?" + urlencode(
                {"keyword": keyword, "pn": page, "ps": page_size}
            )
        elif mode == "recommend":
            upstream = "/x/toy/plaza/recommend?" + urlencode({"page": page, "days": 30})
        else:
            upstream = "/x/toy/plaza/weekly"

        data = bili_toy_json(upstream)
        raw_items = data.get("items") if mode == "weekly" else data.get("list")
        if not isinstance(raw_items, list):
            raw_items = []
        items = []
        for raw in raw_items:
            toy = normalize_toy(raw)
            if toy is not None:
                items.append(toy)

        def as_int(value, default: int = 0) -> int:
            try:
                return int(value)
            except (TypeError, ValueError):
                return default

        if mode in ("category", "search"):
            total = max(0, as_int(data.get("total"), len(items)))
            upstream_page = as_int(data.get("pn"), page)
            upstream_size = as_int(data.get("ps"), page_size)
            if upstream_page >= 1:
                page = upstream_page
            if upstream_size >= 1:
                page_size = upstream_size
            has_more = page * page_size < total
        elif mode == "recommend":
            total = 0
            has_more = len(items) > 0
        else:
            total = len(items)
            has_more = False

        payload = {
            "ok": True,
            "mode": mode,
            "category": category if mode == "category" else "",
            "keyword": keyword if mode == "search" else "",
            "page": page,
            "page_size": page_size,
            "total": total,
            "has_more": has_more,
            "items": items,
            "fetched_at": now_iso(),
        }
        if mode == "weekly" and data.get("edition_no") is not None:
            payload["edition_no"] = data.get("edition_no")
        if mode == "recommend" and data.get("show_date"):
            payload["show_date"] = data.get("show_date")
        self._send_json(200, payload)

    # ---- unified identity endpoint ----------------------------------------- #
    def _api_me(self):
        with database() as conn:
            auth = self._authenticate(conn)
            payload = self._me_payload(conn, auth)
        self._send_json(200, payload)

    # ---- Bilibili identity -------------------------------------------------- #
    def _api_bili_login(self):
        """Launcher-asserted Bilibili login.  Creates/uses a Bilibili identity.

        Unlinked mids get a standalone identity (owner_key "b:<mid>", no email).
        When the mid is already merged into a site account, the same bili_token
        is returned together with that site account (auth_kind "email").
        """
        body = self._json_body_object()
        mid, uname, face, level = parse_bili_payload(body)
        with database() as conn:
            now = now_iso()
            link = conn.execute("SELECT * FROM bili_links WHERE mid = ?", (mid,)).fetchone()
            if link is not None:
                conn.execute(
                    "UPDATE bili_links SET uname = ?, face = ?, level = ?, updated_at = ? WHERE mid = ?",
                    (uname, face, level, now, mid),
                )
                token = link["bili_token"]
                created_at = link["created_at"]
                owner_key = link["owner_key"]
            else:
                token = new_bili_token(conn)
                conn.execute(
                    "INSERT INTO bili_links (mid, uname, face, level, owner_key, bili_token, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (mid, uname, face, level, "b:" + mid, token, now, now),
                )
                created_at = now
                owner_key = "b:" + mid

            bili = {"mid": mid, "uname": uname, "face": face, "level": level, "created_at": created_at}
            if is_bili_owner(owner_key):
                user = bili_only_user(bili)
                kind = "bili"
            else:
                # Merged mid: reflect the owning site account (from the cache
                # written when it was bound / last seen through SSO).
                user = cached_email_user(conn, owner_id(owner_key))
                kind = "email"
        self._send_json(
            200,
            {
                "ok": True,
                "token": token,
                "user": user,
                "bili": bili,
                "auth_kind": kind,
                "owner_key": owner_key,
            },
        )

    def _api_bili_link(self):
        """Bind a Bilibili mid to the signed-in site account (merge if needed)."""
        with database() as conn:
            auth = self._authenticate(conn, require_site_auth=True)
            body = self._json_body_object()
            mid, uname, face, level = parse_bili_payload(body)
            target = auth["owner_key"]          # always "u:<chat-app id>" here
            now = now_iso()
            link = conn.execute("SELECT * FROM bili_links WHERE mid = ?", (mid,)).fetchone()
            if link is None:
                token = new_bili_token(conn)
                conn.execute(
                    "INSERT INTO bili_links (mid, uname, face, level, owner_key, bili_token, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (mid, uname, face, level, target, token, now, now),
                )
                created_at = now
            else:
                owner = link["owner_key"]
                token = link["bili_token"]
                created_at = link["created_at"]
                if owner != target:
                    if not is_bili_owner(owner):
                        raise ApiError(409, "该 B 站账号已绑定其他站点账号，无法自动合并")
                    merge_owner(conn, owner, target)
                conn.execute(
                    "UPDATE bili_links SET uname = ?, face = ?, level = ?, updated_at = ? WHERE mid = ?",
                    (uname, face, level, now, mid),
                )
            bili = {"mid": mid, "uname": uname, "face": face, "level": level, "created_at": created_at}
        self._send_json(200, {"ok": True, "bili": bili, "bili_token": token, "owner_key": target})

    def _api_bili_unlink(self, raw_id: str):
        mid = unquote(raw_id).strip()
        if not MID_RE.match(mid):
            raise ApiError(400, "无效的 B 站 mid")
        with database() as conn:
            auth = self._authenticate(conn, require_site_auth=True)
            account_owner = auth["owner_key"]
            link = conn.execute("SELECT * FROM bili_links WHERE mid = ?", (mid,)).fetchone()
            if link is not None:
                if link["owner_key"] != account_owner:
                    raise ApiError(409, "该 B 站账号不属于当前站点账号")
                conn.execute("DELETE FROM bili_links WHERE mid = ?", (mid,))
            # Idempotent: unlinking an already absent / already revoked mid is fine.
        self._send_json(200, {"ok": True})

    # ---- favorites ---------------------------------------------------------- #
    def _api_favorites_list(self):
        with database() as conn:
            auth = self._authenticate(conn)
            rows = conn.execute(
                "SELECT toy_id, title, url, poster, category, author, version, created_at "
                "FROM favorites WHERE owner_key = ? ORDER BY created_at DESC, rowid DESC",
                (auth["owner_key"],),
            ).fetchall()
        self._send_json(200, {"ok": True, "items": [dict(row) for row in rows]})

    def _api_favorite_put(self, raw_id: str):
        toy_id = clean_toy_id(raw_id)
        with database() as conn:
            auth = self._authenticate(conn)
            owner_key = auth["owner_key"]
            body = self._json_body_object()
            title = required_str(body, "title", 300, "title")
            url = required_str(body, "url", 2048, "url")
            poster = optional_str(body, "poster", 2048, "poster")
            category = optional_str(body, "category", 80, "category")
            author = optional_str(body, "author", 120, "author")
            version_value = body.get("version", 0)
            if isinstance(version_value, bool):
                raise ApiError(400, "version 必须是非负整数")
            try:
                version = int(version_value)
            except (TypeError, ValueError):
                raise ApiError(400, "version 必须是非负整数")
            if version < 0 or version > 2_000_000_000:
                raise ApiError(400, "version 超出范围")
            if version == 0:
                detail = toy_detail(str(toy_id))
                try:
                    version = int(detail.get("version") or 0)
                except (TypeError, ValueError):
                    version = 0
            now = now_iso()
            conn.execute(
                """
                INSERT INTO favorites (owner_key, toy_id, title, url, poster, category, author, version, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(owner_key, toy_id) DO UPDATE SET
                    title = excluded.title,
                    url = excluded.url,
                    poster = excluded.poster,
                    category = excluded.category,
                    author = excluded.author,
                    version = excluded.version,
                    updated_at = excluded.updated_at
                """,
                (owner_key, toy_id, title, url, poster, category, author, version, now, now),
            )
            row = conn.execute(
                "SELECT toy_id, title, url, poster, category, author, version, created_at "
                "FROM favorites WHERE owner_key = ? AND toy_id = ?",
                (owner_key, toy_id),
            ).fetchone()
        self._send_json(200, {"ok": True, "item": dict(row)})

    def _api_favorite_delete(self, raw_id: str):
        toy_id = clean_toy_id(raw_id)
        with database() as conn:
            auth = self._authenticate(conn)
            conn.execute(
                "DELETE FROM favorites WHERE owner_key = ? AND toy_id = ?",
                (auth["owner_key"], toy_id),
            )
        self._send_json(200, {"ok": True})

    # ---- cloud saves -------------------------------------------------------- #
    def _api_cloud_list(self):
        with database() as conn:
            auth = self._authenticate(conn)
            rows = conn.execute(
                "SELECT toy_id, title, size, updated_at FROM cloud_saves "
                "WHERE owner_key = ? ORDER BY updated_at DESC, rowid DESC",
                (auth["owner_key"],),
            ).fetchall()
        self._send_json(200, {"ok": True, "items": [dict(row) for row in rows]})

    def _api_cloud_get(self, raw_id: str):
        toy_id = clean_toy_id(raw_id)
        with database() as conn:
            auth = self._authenticate(conn)
            row = conn.execute(
                "SELECT toy_id, title, data, updated_at FROM cloud_saves WHERE owner_key = ? AND toy_id = ?",
                (auth["owner_key"], toy_id),
            ).fetchone()
        if row is None:
            raise ApiError(404, "未找到该云存档")
        try:
            data = json.loads(row["data"])
        except ValueError:
            raise ApiError(500, "云存档数据损坏")
        self._send_json(
            200,
            {
                "ok": True,
                "item": {
                    "toy_id": row["toy_id"],
                    "title": row["title"],
                    "data": data,
                    "updated_at": row["updated_at"],
                },
            },
        )

    def _api_cloud_put(self, raw_id: str):
        toy_id = clean_toy_id(raw_id)
        with database() as conn:
            auth = self._authenticate(conn)
            owner_key = auth["owner_key"]
            body = self._json_body_object()
            if "data" not in body:
                raise ApiError(400, "缺少 data 字段")
            data = body["data"]
            try:
                serialized = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            except (TypeError, ValueError):
                raise ApiError(400, "data 必须是合法的 JSON 值")
            size = len(serialized.encode("utf-8"))
            if size > MAX_CLOUD_BYTES:
                raise ApiError(413, "云存档数据超过 1 MB 限制")
            title_value = body.get("title")
            if title_value is not None and not isinstance(title_value, str):
                raise ApiError(400, "title 必须是字符串")
            title = title_value.strip() if isinstance(title_value, str) else ""
            if len(title) > 120:
                raise ApiError(400, "title 过长（最多 120 个字符）")
            existing = conn.execute(
                "SELECT title FROM cloud_saves WHERE owner_key = ? AND toy_id = ?", (owner_key, toy_id)
            ).fetchone()
            if not title:
                title = existing["title"] if existing is not None else toy_id
            now = now_iso()
            conn.execute(
                """
                INSERT INTO cloud_saves (owner_key, toy_id, title, data, size, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(owner_key, toy_id) DO UPDATE SET
                    title = excluded.title,
                    data = excluded.data,
                    size = excluded.size,
                    updated_at = excluded.updated_at
                """,
                (owner_key, toy_id, title, serialized, size, now),
            )
        self._send_json(200, {"ok": True, "item": {"toy_id": toy_id, "title": title, "updated_at": now}})

    def _api_cloud_delete(self, raw_id: str):
        toy_id = clean_toy_id(raw_id)
        with database() as conn:
            auth = self._authenticate(conn)
            conn.execute(
                "DELETE FROM cloud_saves WHERE owner_key = ? AND toy_id = ?",
                (auth["owner_key"], toy_id),
            )
        self._send_json(200, {"ok": True})


# --------------------------------------------------------------------------- #
# Entry point
# --------------------------------------------------------------------------- #
def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass

    init_storage()

    if not (WEB_DIR / "index.html").is_file():
        sys.stderr.write("[toyhub] warning: web UI not found at {}\n".format(WEB_DIR))

    try:
        httpd = ThreadingHTTPServer((HOST, PORT), ToyHubHandler)
    except OSError as exc:
        sys.stderr.write("[toyhub] cannot bind {}:{}: {}\n".format(HOST, PORT, exc))
        return 1
    httpd.daemon_threads = True

    shown_host = "127.0.0.1" if HOST in ("0.0.0.0", "::") else HOST
    support_state = "loaded" if SUPPORT_PATH.is_file() else "not found, using defaults"
    print("BiliToy Hub {} starting".format(VERSION))
    print("  URL      : http://{}:{}".format(shown_host, PORT))
    print("  Bind     : {}".format(HOST))
    print("  Web root : {}".format(WEB_DIR))
    print("  Database : {}".format(DB_PATH))
    print("  Support  : {} ({})".format(SUPPORT_PATH, support_state))
    print("  Site auth: {} (email identity via /api/auth/me)".format(AUTH_BASE))
    print("  No email verification, no follow/like/coin gate. Ctrl+C to stop.")
    sys.stdout.flush()

    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        print("\n[toyhub] stopped")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
