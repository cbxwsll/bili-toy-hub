#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""End-to-end smoke test for BiliToy Hub (site-SSO edition), stdlib only.

Starts a fake site account centre (a small stand-in for chat-app) and the Toy
Hub server against a throw-away data directory on a test port, then exercises:

  * health / static UI (prefix-safe relative assets, absolute site auth calls)
  * SSO email identity through /api/auth/me (Bearer token + skylin_sso cookie)
  * favorites and cloud saves keyed by owner_key
  * independent Bilibili identities issued by /api/bili/login
  * binding a Bilibili identity to a site account (merge), 409 for conflicts
  * unified /api/auth/me for both identities, unlink + token revocation
  * behaviour when the site account centre is unavailable (503)
  * support config, public stats, CORS, path safety, error shapes

Run:
    python smoke_test.py
    # optional: TOY_HUB_TEST_PORT=8790 python smoke_test.py

Exits with code 0 only if every check passes.
"""

from __future__ import annotations

import http.cookiejar
import base64
import gzip
import json
import os
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
HOST = "127.0.0.1"
PORT = int(os.environ.get("TOY_HUB_TEST_PORT", "8789"))
BASE = "http://{}:{}".format(HOST, PORT)


# --------------------------------------------------------------------------- #
# Fake site account centre (chat-app stand-in)
# --------------------------------------------------------------------------- #
class FakeChatApp:
    """Minimal stand-in for chat-app's /api/auth/* contract.

    POST /api/auth/register {email, nickname?, password} -> {ok, token, user}
    POST /api/auth/login    {email, password}            -> {ok, token, user}
    POST /api/auth/logout                                -> {ok}
    GET  /api/auth/me                                    -> {ok, user}
    Accepts Bearer tokens and the skylin_sso cookie.
    """

    def __init__(self, port=0):
        self.users = {}
        self.by_email = {}
        self.passwords = {}
        self.tokens = {}
        self.next_id = 101
        self.lock = threading.Lock()
        self._stopped = False
        self.httpd = ThreadingHTTPServer(("127.0.0.1", port), self._make_handler())
        self.httpd.daemon_threads = True
        self.base = "http://127.0.0.1:{}".format(self.httpd.server_address[1])
        self.thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True
        )
        self.thread.start()

    @staticmethod
    def cookie_header(token):
        return "skylin_sso={}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600".format(token)

    def stop(self):
        if self._stopped:
            return
        self._stopped = True
        try:
            self.httpd.shutdown()
        finally:
            self.httpd.server_close()

    def _make_handler(self):
        app = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def _send(self, status, payload, extra_headers=None):
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                for key, value in extra_headers or []:
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(body)

            def _read_json(self):
                length = int(self.headers.get("Content-Length") or 0)
                if not length:
                    return {}
                try:
                    return json.loads(self.rfile.read(length).decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    return None

            def _cookie_token(self):
                raw = self.headers.get("Cookie") or ""
                jar = SimpleCookie()
                try:
                    jar.load(raw)
                except Exception:
                    return None
                morsel = jar.get("skylin_sso")
                return morsel.value if morsel and morsel.value else None

            def _token(self):
                authz = self.headers.get("Authorization") or ""
                parts = authz.strip().split(None, 1)
                if len(parts) == 2 and parts[0].lower() == "bearer" and parts[1].strip():
                    return parts[1].strip()
                return self._cookie_token()

            def _user(self):
                token = self._token()
                with app.lock:
                    uid = app.tokens.get(token)
                    return app.users.get(uid) if uid is not None else None

            def do_GET(self):
                path = self.path.split("?", 1)[0]
                if path == "/api/auth/me":
                    user = self._user()
                    if user is None:
                        return self._send(401, {"ok": False, "error": "unauthorized"})
                    return self._send(200, {"ok": True, "user": user})
                return self._send(404, {"ok": False, "error": "not found"})

            def do_POST(self):
                path = self.path.split("?", 1)[0]
                body = self._read_json()
                if body is None:
                    return self._send(400, {"ok": False, "error": "bad json"})
                if not isinstance(body, dict):
                    return self._send(400, {"ok": False, "error": "bad body"})

                if path == "/api/auth/register":
                    email = str(body.get("email") or "").strip().lower()
                    password = str(body.get("password") or "")
                    nickname = str(body.get("nickname") or "").strip() or email.split("@")[0][:20]
                    if "@" not in email or len(password) < 6:
                        return self._send(400, {"ok": False, "error": "invalid email or password"})
                    with app.lock:
                        if email in app.by_email:
                            return self._send(409, {"ok": False, "error": "该邮箱已注册"})
                        uid = app.next_id
                        app.next_id += 1
                        user = {
                            "id": uid,
                            "email": email,
                            "nickname": nickname[:20],
                            "username": "user{}".format(uid),
                        }
                        app.users[uid] = user
                        app.by_email[email] = uid
                        app.passwords[email] = password
                        token = "sso_" + secrets.token_urlsafe(24)
                        app.tokens[token] = uid
                    return self._send(
                        200, {"ok": True, "token": token, "user": user},
                        [("Set-Cookie", app.cookie_header(token))],
                    )

                if path == "/api/auth/login":
                    email = str(body.get("email") or "").strip().lower()
                    password = str(body.get("password") or "")
                    with app.lock:
                        uid = app.by_email.get(email)
                        user = app.users.get(uid) if uid is not None else None
                        if user is None or app.passwords.get(email) != password:
                            return self._send(401, {"ok": False, "error": "邮箱或密码错误"})
                        token = "sso_" + secrets.token_urlsafe(24)
                        app.tokens[token] = uid
                    return self._send(
                        200, {"ok": True, "token": token, "user": user},
                        [("Set-Cookie", app.cookie_header(token))],
                    )

                if path == "/api/auth/logout":
                    token = self._token()
                    with app.lock:
                        app.tokens.pop(token, None)
                    return self._send(
                        200, {"ok": True},
                        [("Set-Cookie", "skylin_sso=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")],
                    )

                return self._send(404, {"ok": False, "error": "not found"})

        return Handler


# --------------------------------------------------------------------------- #
# Fake Bilibili Toy plaza (stand-in for api.bilibili.com/x/toy/plaza/*)
# --------------------------------------------------------------------------- #
class FakeBiliToy:
    """In-memory Bilibili Toy plaza for the public /api/toys proxy tests."""

    def __init__(self):
        self.items = self._make_items()
        self.requests = []
        self.lock = threading.Lock()
        self._stopped = False
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), self._make_handler())
        self.httpd.daemon_threads = True
        self.base = "http://127.0.0.1:{}".format(self.httpd.server_address[1])
        self.thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True
        )
        self.thread.start()

    RSA_PUBLIC_KEY = """-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDjb4V7EidX/ym28t2ybo0U6t0n
6p4ej8VjqKHg100va6jkNbNTrLQqMCQCAYtXMXXp2Fwkk6WR+12N9zknLjf+C9sx
/+l48mjUU8RqahiFD1XT/u2e0m2EN029OhCgkHx3Fc/KlFSIbak93EH/XlYis0w+
Xl69GV6klzgxW6d2xQIDAQAB
-----END PUBLIC KEY-----"""

    @staticmethod
    def _make_items():
        categories = ["GAME", "TOOL", "INTERACTIVE_PLAY", "GUIDE", "COLLECTION", "TEST", "OTHER"]
        items = []
        for index in range(30):
            number = index + 1
            items.append(
                {
                    "id": 71000000000000 + index,
                    "title": "Toy {} 测试作品".format(number),
                    "poster_url": "https://i0.hdslb.com/bfs/static/toy/app/test{}/poster.jpg".format(number),
                    "url": "https://www.bilibili.com/toy/test{}/index.html".format(number),
                    "category": categories[index % len(categories)],
                    "user_info": {
                        "mid": 2000 + index,
                        "name": "作者{}".format(number),
                        "face": "https://i0.hdslb.com/bfs/face/test{}.jpg".format(number),
                    },
                    "play_count": 10000 + index,
                    "version": index + 1,
                }
            )
        return items

    def stop(self):
        if self._stopped:
            return
        self._stopped = True
        try:
            self.httpd.shutdown()
        finally:
            self.httpd.server_close()

    def _make_handler(self):
        app = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def _send(self, status, payload, extra_headers=None):
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                for key, value in extra_headers or []:
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(body)

            def _send_raw(self, status, body, content_type, extra_headers=None):
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                for key, value in extra_headers or []:
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                parsed = urllib.parse.urlparse(self.path)
                params = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)

                def first(key, default=""):
                    values = params.get(key)
                    return values[0] if values else default

                with app.lock:
                    app.requests.append(self.path)

                if parsed.path.startswith("/outer/toy/"):
                    slug = parsed.path[len("/outer/toy/"):].split("/", 1)[0]
                    if slug == "test1":
                        outer = (
                            '<!doctype html><html><head><title>outer</title></head><body>'
                            '<iframe src="{}/toy/test1/71000000000000-v77/index.html"></iframe>'
                            '</body></html>'
                        ).format(app.base)
                        return self._send_raw(200, outer.encode("utf-8"), "text/html; charset=utf-8")
                    gate = (
                        '<!doctype html><html><head></head><body>'
                        '<script>window.__TOY_LOGIN_GATE__={v:1,reason:"watermark"};</script>'
                        '</body></html>'
                    )
                    return self._send_raw(200, gate.encode("utf-8"), "text/html; charset=utf-8")

                if parsed.path == "/x/toy/plaza/category":
                    category = first("category", "ALL").upper()
                    try:
                        page = max(1, int(first("pn", "1")))
                        size = max(1, int(first("ps", "24")))
                    except ValueError:
                        return self._send(400, {"code": -400, "message": "bad page"})
                    items = app.items if category == "ALL" else [
                        item for item in app.items if item["category"] == category
                    ]
                    start = (page - 1) * size
                    return self._send(
                        200,
                        {
                            "code": 0,
                            "message": "OK",
                            "data": {"list": items[start:start + size], "pn": page, "ps": size, "total": len(items)},
                        },
                    )

                if parsed.path == "/x/toy/plaza/search":
                    keyword = first("keyword", "")
                    if keyword == "__error__":
                        return self._send(500, {"code": -500, "message": "fake upstream failure"})
                    try:
                        page = max(1, int(first("pn", "1")))
                        size = max(1, int(first("ps", "24")))
                    except ValueError:
                        return self._send(400, {"code": -400, "message": "bad page"})
                    items = [item for item in app.items if keyword.lower() in item["title"].lower()]
                    start = (page - 1) * size
                    return self._send(
                        200,
                        {
                            "code": 0,
                            "message": "OK",
                            "data": {"list": items[start:start + size], "pn": page, "ps": size, "total": len(items)},
                        },
                    )

                if parsed.path == "/x/toy/plaza/recommend":
                    try:
                        page = max(1, int(first("page", "1")))
                    except ValueError:
                        page = 1
                    start = (page - 1) * 12
                    return self._send(
                        200,
                        {
                            "code": 0,
                            "message": "OK",
                            "data": {
                                "show_date": "2026-12-30",
                                "list": app.items[start:start + 12],
                                "fixed_head_count": 0,
                                "daily_recommends": [],
                            },
                        },
                    )

                if parsed.path == "/x/toy/plaza/weekly":
                    return self._send(
                        200,
                        {
                            "code": 0,
                            "message": "OK",
                            "data": {
                                "edition_no": 7,
                                "status": 1,
                                "published_at": 0,
                                "items": app.items[:5],
                                "item_count": 5,
                            },
                        },
                    )

                if parsed.path == "/x/toy/detail":
                    toy_id = first("id", "")
                    for item in app.items:
                        if str(item.get("id")) == toy_id:
                            return self._send(200, {"code": 0, "message": "0", "data": item})
                    return self._send(404, {"code": -404, "message": "toy not found"})

                if parsed.path == "/x/passport-login/captcha":
                    return self._send(
                        200,
                        {
                            "code": 0,
                            "message": "0",
                            "data": {
                                "type": "geetest",
                                "token": "fake-captcha-token",
                                "geetest": {"gt": "fake-gt", "challenge": "fake-challenge"},
                            },
                        },
                    )

                if parsed.path == "/x/passport-login/web/key":
                    return self._send(
                        200,
                        {
                            "code": 0,
                            "message": "0",
                            "data": {"hash": "0123456789abcdef", "key": app.RSA_PUBLIC_KEY},
                        },
                    )

                if parsed.path == "/x/web-interface/nav":
                    cookie_header = self.headers.get("Cookie", "")
                    if "SESSDATA=web-sess" not in cookie_header:
                        return self._send(200, {"code": 0, "message": "0", "data": {"isLogin": False}})
                    return self._send(
                        200,
                        {
                            "code": 0,
                            "message": "0",
                            "data": {
                                "isLogin": True,
                                "mid": "777001",
                                "uname": "WebBili",
                                "face": "https://i0.hdslb.com/bfs/face/web.jpg",
                                "level_info": {"current_level": 4},
                            },
                        },
                    )

                if parsed.path == "/x/passport-login/web/qrcode/generate":
                    return self._send(
                        200,
                        {
                            "code": 0,
                            "message": "0",
                            "data": {
                                "url": "https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=pendingkey0000000000000000000000",
                                "qrcode_key": "pendingkey0000000000000000000000",
                            },
                        },
                    )

                if parsed.path == "/x/passport-login/web/qrcode/poll":
                    key = first("qrcode_key", "")
                    if key.startswith("success"):
                        return self._send(
                            200,
                            {
                                "code": 0,
                                "message": "0",
                                "data": {
                                    "url": "https://passport.biligame.com/crossDomain?...",
                                    "refresh_token": "fake",
                                    "timestamp": 1,
                                    "code": 0,
                                    "message": "",
                                },
                            },
                            extra_headers=[
                                ("Set-Cookie", "SESSDATA=web-sess; Path=/; HttpOnly"),
                                ("Set-Cookie", "bili_jct=web-jct; Path=/"),
                                ("Set-Cookie", "DedeUserID=777001; Path=/"),
                            ],
                        )
                    if key.startswith("scanned"):
                        return self._send(200, {"code": 0, "message": "0", "data": {"code": 86090, "message": "二维码已扫码未确认"}})
                    if key.startswith("expired"):
                        return self._send(200, {"code": 0, "message": "0", "data": {"code": 86038, "message": "二维码已失效"}})
                    return self._send(200, {"code": 0, "message": "0", "data": {"code": 86101, "message": "未扫码"}})

                if parsed.path.startswith("/toy/"):
                    if parsed.path == "/toy/redirected/999-v10/index.html":
                        target = app.base + "/toy/redirected/999-v51748/index.html"
                        return self._send_raw(
                            302,
                            b"",
                            "text/html; charset=utf-8",
                            [("Location", target)],
                        )
                    if parsed.path == "/toy/redirected/999-v51748/index.html":
                        inner = (
                            '<!doctype html><html><head>'
                            '<script src="//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js"></script>'
                            '</head><body><div id="app">FAKE_REDIRECTED</div>'
                            '<script src="./assets/app.js"></script></body></html>'
                        )
                        return self._send_raw(200, inner.encode("utf-8"), "text/html; charset=utf-8")
                    if parsed.path == "/toy/redirected/999-v51748/assets/app.js":
                        return self._send_raw(
                            200,
                            b"window.__fakeRedirected = true;",
                            "application/javascript; charset=utf-8",
                        )
                    if parsed.path == "/toy/gated/index.html":
                        inner = (
                            '<!doctype html><html><head>'
                            '<script src="//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js"></script>'
                            '</head><body><div id="app">FAKE_GATED</div>'
                            '<script src="./game.js"></script></body></html>'
                        )
                        return self._send_raw(200, inner.encode("utf-8"), "text/html; charset=utf-8")
                    if parsed.path == "/toy/gated/game.js":
                        return self._send_raw(200, b"window.__fakeGatedGame = true;", "application/javascript; charset=utf-8")
                    if parsed.path == "/toy/test1/71000000000000-v77/index.html":
                        inner = (
                            '<!doctype html><html><head>'
                            '<script src="//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js"></script>'
                            '<script>if(window.self===window.top){window.location.replace("https://www.bilibili.com/toy/test1/71000000000000-v1/index.html");}</script>'
                            '</head><body><div id="app">FAKE_TOY</div>'
                            '<script type="module" src="./assets/app.js"></script></body></html>'
                        )
                        return self._send_raw(200, inner.encode("utf-8"), "text/html; charset=utf-8")
                    if parsed.path == "/toy/test1/71000000000000-v77/assets/app.js":
                        body = gzip.compress(b"window.__fakeToyLoaded = true;")
                        return self._send_raw(
                            200,
                            body,
                            "application/javascript; charset=utf-8",
                            [("Content-Encoding", "gzip")],
                        )
                    if parsed.path == "/toy/test1/71000000000000-v77/assets/style.css":
                        return self._send_raw(200, b"body{color:#111}", "text/css; charset=utf-8")
                    if parsed.path == "/toy/test1/71000000000000-v77/assets/app-1234abcd.js":
                        body = gzip.compress(b"window.__fakeHashedAsset = true;")
                        return self._send_raw(
                            200,
                            body,
                            "application/javascript; charset=utf-8",
                            [("Content-Encoding", "gzip")],
                        )
                    if parsed.path == "/toy/test1/71000000000000-v77/assets/terrain-1234abcd.hdr":
                        return self._send_raw(
                            200,
                            b"HDR!" + b"0123456789abcdef" * 512,
                            "application/octet-stream",
                        )
                    return self._send(404, {"code": -404, "message": "asset not found"})

                return self._send(404, {"code": -404, "message": "not found"})

            def do_POST(self):
                parsed = urllib.parse.urlparse(self.path)
                raw_length = self.headers.get("Content-Length") or "0"
                try:
                    length = int(raw_length)
                except ValueError:
                    length = 0
                raw = self.rfile.read(length) if length > 0 else b""
                with app.lock:
                    app.requests.append(self.path)
                if parsed.path == "/x/passport-login/web/login":
                    form = urllib.parse.parse_qs(raw.decode("utf-8", "replace"), keep_blank_values=True)

                    def field(name):
                        values = form.get(name)
                        return values[0] if values else ""

                    if field("validate") == "bad":
                        return self._send(200, {"code": -105, "message": "验证码错误", "data": None})
                    if field("username") == "blocked@example.com":
                        return self._send(
                            200,
                            {
                                "code": 0,
                                "message": "0",
                                "data": {"status": 2, "message": "本次登录环境存在风险", "url": "", "refresh_token": "", "timestamp": 0},
                            },
                        )
                    try:
                        cipher = base64.b64decode(field("password"))
                        cipher_ok = len(cipher) == 128 and field("password") != "not-a-real-password"
                    except (ValueError, TypeError):
                        cipher_ok = False
                    if not cipher_ok:
                        return self._send(200, {"code": 86000, "message": "RSA解密失败", "data": None})
                    return self._send(
                        200,
                        {
                            "code": 0,
                            "message": "0",
                            "data": {"status": 0, "message": "", "url": "", "refresh_token": "fake", "timestamp": 1},
                        },
                        extra_headers=[
                            ("Set-Cookie", "SESSDATA=web-sess; Path=/; HttpOnly"),
                            ("Set-Cookie", "bili_jct=web-jct; Path=/"),
                            ("Set-Cookie", "DedeUserID=777001; Path=/"),
                        ],
                    )
                if parsed.path == "/x/passport-login/web/sms/send":
                    form = urllib.parse.parse_qs(raw.decode("utf-8", "replace"), keep_blank_values=True)

                    def sms_field(name):
                        values = form.get(name)
                        return values[0] if values else ""

                    if sms_field("tel") == "1002":
                        return self._send(200, {"code": 1002, "message": "手机号格式错误", "data": None})
                    if sms_field("validate") == "bad":
                        return self._send(200, {"code": 2406, "message": "极验失败", "data": None})
                    if not sms_field("token") or not sms_field("challenge"):
                        return self._send(200, {"code": -400, "message": "参数错误", "data": None})
                    return self._send(200, {"code": 0, "message": "0", "data": {"captcha_key": "fake-sms-key"}})
                if parsed.path == "/x/passport-login/web/login/sms":
                    form = urllib.parse.parse_qs(raw.decode("utf-8", "replace"), keep_blank_values=True)

                    def sms_field(name):
                        values = form.get(name)
                        return values[0] if values else ""

                    if sms_field("code") != "123456":
                        return self._send(200, {"code": 1006, "message": "请输入正确的短信验证码", "data": None})
                    if sms_field("captcha_key") != "fake-sms-key":
                        return self._send(200, {"code": 1007, "message": "短信验证码已过期", "data": None})
                    return self._send(
                        200,
                        {"code": 0, "message": "0", "data": {"is_new": False, "status": 0, "url": "https://www.bilibili.com"}},
                        extra_headers=[
                            ("Set-Cookie", "SESSDATA=web-sess; Path=/; HttpOnly"),
                            ("Set-Cookie", "bili_jct=web-jct; Path=/"),
                            ("Set-Cookie", "DedeUserID=777001; Path=/"),
                        ],
                    )
                return self._send(404, {"code": -404, "message": "not found"})

        return Handler


# --------------------------------------------------------------------------- #
# Test helpers
# --------------------------------------------------------------------------- #
class Tester:
    def __init__(self):
        self.passed = 0
        self.failed = 0
        self.failures = []

    def section(self, title):
        print("\n== {} ==".format(title))

    def check(self, name, condition, detail=""):
        if condition:
            self.passed += 1
            print("  PASS  {}".format(name))
        else:
            self.failed += 1
            self.failures.append(name)
            suffix = "  [{}]".format(detail) if detail else ""
            print("  FAIL  {}{}".format(name, suffix))


def call(method, path, body=None, token=None, headers=None, opener=None, base=None):
    """HTTP request without automatic redirects. Returns (status, headers, payload, text)."""
    hdrs = {"Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    if token:
        hdrs["Authorization"] = "Bearer " + token
    if headers:
        hdrs.update(headers)
    request = urllib.request.Request((base or BASE) + path, data=data, headers=hdrs, method=method)
    client = opener or urllib.request.build_opener()
    try:
        with client.open(request, timeout=25) as response:
            status = response.status
            response_headers = response.headers
            raw = response.read()
    except urllib.error.HTTPError as exc:
        status = exc.code
        response_headers = exc.headers
        raw = exc.read()
    text = raw.decode("utf-8", "replace")
    try:
        payload = json.loads(text) if text else None
    except ValueError:
        payload = None
    return status, response_headers, payload, text


def wait_for_health(timeout=20.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(BASE + "/api/health", timeout=1) as response:
                if response.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def main():
    tester = Tester()
    temp_root = Path(tempfile.mkdtemp(prefix="toyhub_smoke_"))
    data_dir = temp_root / "data"
    support_path = temp_root / "support.json"
    log_path = temp_root / "server.log"
    db_path = data_dir / "toyhub.db"

    fake = FakeChatApp()
    bili = FakeBiliToy()

    def db_exec(sql, params=()):
        conn = sqlite3.connect(str(db_path), timeout=10)
        try:
            conn.execute(sql, params)
            conn.commit()
        finally:
            conn.close()

    def db_query(sql, params=()):
        conn = sqlite3.connect(str(db_path), timeout=10)
        conn.row_factory = sqlite3.Row
        try:
            return [dict(row) for row in conn.execute(sql, params).fetchall()]
        finally:
            conn.close()

    def site_login(email, password):
        status, _, payload, _ = call(
            "POST", "/api/auth/login", {"email": email, "password": password}, base=fake.base
        )
        return status, payload

    env = os.environ.copy()
    env.update(
        {
            "TOY_HUB_PORT": str(PORT),
            "TOY_HUB_HOST": HOST,
            "TOY_HUB_DATA": str(data_dir),
            "TOY_HUB_SUPPORT": str(support_path),
            "TOY_HUB_AUTH_BASE": fake.base,
            "TOY_HUB_BILI_BASE": bili.base,
            "TOY_HUB_PLAY_BASE": bili.base,
            "TOY_HUB_PASSPORT_BASE": bili.base,
            "TOY_HUB_WEB_BASE": bili.base + "/outer",
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUTF8": "1",
        }
    )
    log_handle = open(log_path, "w", encoding="utf-8")
    server = subprocess.Popen(
        [sys.executable, str(BASE_DIR / "server.py")],
        cwd=str(BASE_DIR),
        env=env,
        stdout=log_handle,
        stderr=subprocess.STDOUT,
    )
    print("BiliToy Hub smoke test (site SSO)")
    print("  server    : {}".format(BASE_DIR / "server.py"))
    print("  python    : {}".format(sys.executable))
    print("  toyhub    : {}".format(BASE))
    print("  fake auth : {}".format(fake.base))
    print("  fake bili : {}".format(bili.base))
    print("  data      : {}".format(data_dir))

    passed = False
    try:
        if not wait_for_health():
            print("FATAL: server did not become healthy on {}".format(BASE))
            return 2
        print("  server is up")

        # ------------------------------------------------------------------ #
        tester.section("1. health, static UI, prefix-safe assets, CORS, path safety")
        status, headers, payload, _ = call("GET", "/api/health")
        tester.check("GET /api/health -> 200", status == 200, str(status))
        tester.check(
            "health payload has ok/name/version/time",
            isinstance(payload, dict) and payload.get("ok") is True and payload.get("name") == "BiliToy Hub"
            and payload.get("version") and payload.get("time"),
            str(payload),
        )
        tester.check("health has Access-Control-Allow-Origin: *", headers.get("Access-Control-Allow-Origin") == "*")

        status, headers, _, html = call("GET", "/")
        tester.check("GET / -> 200 HTML", status == 200 and "text/html" in (headers.get("Content-Type") or ""), str(status))
        tester.check("index contains brand + no-email-code notice", "TOY" in html and "无需邮箱验证码；这是自托管个人服务" in html)
        tester.check("index has no external http(s) asset tags", "<script src=\"http" not in html and "<link rel=\"stylesheet\" href=\"http" not in html)
        tester.check(
            "index uses prefix-safe relative asset URLs",
            'href="styles.css"' in html and 'src="app.js"' in html
            and 'href="/styles.css"' not in html and 'src="/app.js"' not in html,
            "expected relative styles.css / app.js",
        )
        status, headers, _, css = call("GET", "/styles.css")
        tester.check("GET /styles.css -> 200 CSS", status == 200 and "text/css" in (headers.get("Content-Type") or ""), str(status))
        status, headers, _, js = call("GET", "/app.js")
        tester.check("GET /app.js -> 200 JS", status == 200 and "javascript" in (headers.get("Content-Type") or ""), str(status))
        status, login_headers, _, login_html = call("GET", "/bili-login.html")
        tester.check(
            "web Bilibili login page is served with a Geetest-compatible CSP",
            status == 200 and "B 站登录 / 绑定" in login_html
            and "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:" in (login_headers.get("Content-Security-Policy") or "")
            and "frame-ancestors 'none'" in (login_headers.get("Content-Security-Policy") or "")
            and 'src="bili-login.js"' in login_html,
            str(status),
        )
        tester.check(
            "web login defaults to SMS code and offers password + QR tabs",
            'data-method="sms"' in login_html and "验证码登录" in login_html
            and "密码登录" in login_html and "二维码登录" in login_html
            and 'id="smsForm"' in login_html and 'id="passwordForm"' in login_html
            and 'id="qrPanel"' in login_html,
            "expected three login methods",
        )
        status, login_js_headers, _, login_js = call("GET", "/bili-login.js")
        tester.check(
            "web Bilibili login script uses the password API and keeps no password",
            status == 200 and "javascript" in (login_js_headers.get("Content-Type") or "")
            and "api/bili/web/login" in login_js and "api/bili/web/captcha" in login_js
            and "api/bili/web/sms/send" in login_js and "api/bili/web/sms/login" in login_js
            and "api/bili/web/qrcode" in login_js
            and "passwordInput.value = ''" in login_js,
            str(status),
        )
        status, qr_headers, _, qr_js = call("GET", "/qrcode.min.js")
        tester.check(
            "vendored QR renderer is served locally",
            status == 200 and "javascript" in (qr_headers.get("Content-Type") or "")
            and "QRCode" in qr_js and "toCanvas" in qr_js,
            str(status),
        )
        tester.check("app.js uses same-origin credentials", "credentials: 'same-origin'" in js)
        tester.check(
            "app.js calls Toy Hub APIs with relative URLs (fetch(apiUrl(...)))",
            "function apiUrl" in js and "fetch(apiUrl(" in js and "fetch('/api" not in js and 'fetch("/api' not in js,
            "apiUrl helper + fetch(apiUrl(...)) expected",
        )
        tester.check(
            "app.js calls site-root auth absolutely via siteAuthUrl (register/login/logout)",
            "function siteAuthUrl" in js and "fetch(siteAuthUrl(" in js
            and "siteAuth('/api/auth/register'" in js and "siteAuth('/api/auth/login'" in js
            and "siteAuth('/api/auth/logout'" in js,
            "siteAuth helper / site-root auth calls expected",
        )
        tester.check("app.js derives an empty nickname from the email local part (<=20 chars)", "split('@')[0].slice(0, 20)" in js and "body.nickname" in js)
        tester.check("app.js no longer uses the removed local toyhub_session flow", "toyhub_session" not in js)
        tester.check(
            "index exposes the public Toy 广场 as the landing view",
            'data-tab="toys"' in html and 'id="view-toys"' in html and 'id="toysGrid"' in html
            and 'id="guestPlazaBtn"' in html,
            "expected public Toy 广场 markup",
        )
        tester.check(
            "app.js wires the Toy 广场 proxy and the web runner (no launcher protocol)",
            "/api/toys" in js and "function loadToys" in js and "function toyCardHtml" in js
            and "data-toy-mode" in html and "function toyPlayHref" in js
            and "进入游戏" in js and "B 站打开" in js and "bilitoy://" not in js
            and "启动器启动" not in js and 'href="bili-login.html"' in html,
            "expected Toy 广场 loader + web runner links + login/bind entry",
        )
        status, _, _, _ = call("GET", "/does-not-exist.txt")
        tester.check("unknown static path -> 404", status == 404, str(status))
        status, _, _, _ = call("GET", "/%2e%2e/server.py")
        tester.check("encoded path traversal -> 404", status == 404, str(status))
        status, _, _, _ = call("GET", "/../server.py")
        tester.check("plain path traversal -> 404", status == 404, str(status))

        status, headers, _, _ = call(
            "OPTIONS", "/api/favorites",
            headers={
                "Origin": "http://example.test",
                "Access-Control-Request-Method": "PUT",
                "Access-Control-Request-Headers": "Authorization, Content-Type, X-Bili-Token",
            },
        )
        allow_methods = headers.get("Access-Control-Allow-Methods") or ""
        allow_headers = headers.get("Access-Control-Allow-Headers") or ""
        tester.check("OPTIONS preflight -> 204", status == 204, str(status))
        tester.check("preflight allows origin *", headers.get("Access-Control-Allow-Origin") == "*")
        tester.check(
            "preflight allows GET/POST/PUT/DELETE/OPTIONS",
            all(m in allow_methods for m in ("GET", "POST", "PUT", "DELETE", "OPTIONS")), allow_methods,
        )
        tester.check(
            "preflight allows Authorization, Content-Type, X-Bili-Token",
            all(n in allow_headers for n in ("Authorization", "Content-Type", "X-Bili-Token")), allow_headers,
        )
        # Toy Hub must NOT serve its own register/login/logout; those live in
        # chat-app at the absolute site root.
        for auth_path in ("/api/auth/register", "/api/auth/login", "/api/auth/logout"):
            status, _, payload, _ = call("POST", auth_path, {"email": "x@example.com", "password": "secret123"})
            tester.check(
                "Toy Hub does not serve {} (chat-app owns site auth) -> 404".format(auth_path),
                status == 404 and payload.get("ok") is False, "{} {}".format(status, str(payload)[:80]),
            )

        # ------------------------------------------------------------------ #
        tester.section("2. site SSO email identity (fake chat-app)")
        status, hdrs, payload, _ = call("GET", "/api/auth/me")
        tester.check("unauthenticated GET /api/auth/me -> 401 JSON", status == 401 and payload.get("ok") is False, str(status))
        tester.check("401 carries CORS header", hdrs.get("Access-Control-Allow-Origin") == "*")
        status, _, _, _ = call("GET", "/api/favorites")
        tester.check("unauthenticated GET /api/favorites -> 401", status == 401, str(status))
        status, _, _, _ = call("GET", "/api/auth/me", token="definitely-not-a-token")
        tester.check("unknown bearer token -> 401 (validated against chat-app)", status == 401, str(status))

        status, _, payload, _ = call(
            "POST", "/api/auth/register",
            {"email": "alpha@example.com", "nickname": "Alpha", "password": "secret123"}, base=fake.base,
        )
        tester.check("fake chat-app register alpha -> 200", status == 200 and payload.get("token"), str(status))
        token1 = payload["token"]
        uid1 = payload["user"]["id"]
        owner1 = "u:{}".format(uid1)
        status, _, payload, _ = call(
            "POST", "/api/auth/register",
            {"email": "alpha@example.com", "nickname": "Alpha", "password": "secret123"}, base=fake.base,
        )
        tester.check("duplicate email at chat-app -> 409", status == 409, str(status))

        status, _, payload, text = call("GET", "/api/auth/me", token=token1)
        me1 = payload or {}
        tester.check(
            "Toy Hub /api/auth/me with SSO Bearer -> email identity",
            status == 200 and me1.get("ok") is True and me1.get("auth_kind") == "email" and me1.get("owner_key") == owner1
            and me1["user"]["id"] == uid1 and me1["user"]["email"] == "alpha@example.com"
            and me1["user"]["nickname"] == "Alpha" and me1["user"]["display_name"] == "Alpha"
            and me1.get("bili_links") == [] and me1.get("favorites_count") == 0 and me1.get("cloud_count") == 0,
            str(me1)[:400],
        )
        tester.check("Toy Hub /api/auth/me returns no password material", "password" not in text.lower() and "skylin_sso=" not in text, text[:120])
        tester.check("Toy Hub /api/auth/me reports via=sso_bearer", me1.get("via") == "sso_bearer", str(me1.get("via")))

        jar = http.cookiejar.CookieJar()
        cookie_client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
        status, _, payload, _ = call(
            "POST", "/api/auth/login", {"email": "alpha@example.com", "password": "secret123"},
            base=fake.base, opener=cookie_client,
        )
        tester.check("fake chat-app cookie login -> 200", status == 200 and payload.get("token"), str(status))
        status, _, payload, _ = call("GET", "/api/auth/me", opener=cookie_client)
        me_cookie = payload or {}
        tester.check(
            "Toy Hub /api/auth/me with only skylin_sso cookie (forwarded to chat-app) -> 200",
            status == 200 and me_cookie.get("auth_kind") == "email" and me_cookie.get("via") == "sso_cookie"
            and me_cookie.get("owner_key") == owner1 and me_cookie["user"]["nickname"] == "Alpha",
            str(me_cookie)[:300],
        )

        status, _, payload, _ = call(
            "POST", "/api/auth/register",
            {"email": "beta@example.com", "nickname": "Beta", "password": "secret456"}, base=fake.base,
        )
        token2 = payload["token"]
        uid2 = payload["user"]["id"]
        owner2 = "u:{}".format(uid2)
        tester.check("fake chat-app register beta -> 200 with a different id", status == 200 and uid2 != uid1, str(status))
        # SSO tokens are validated live, not cached into a Toy Hub session.
        fake.tokens.pop(token2, None)
        status, _, _, _ = call("GET", "/api/auth/me", token=token2)
        tester.check("revoked site token is rejected by Toy Hub -> 401 (no local session)", status == 401, str(status))
        status, payload2 = site_login("beta@example.com", "secret456")
        token2 = payload2["token"]
        tester.check("beta can log in again at the site account centre", status == 200, str(status))

        # ------------------------------------------------------------------ #
        tester.section("3. favorites keyed by site owner_key")
        status, _, payload, _ = call("GET", "/api/favorites", token=token1)
        tester.check("GET /api/favorites (empty) -> 200", status == 200 and payload.get("items") == [], str(status))
        fav_one = {
            "title": "合成大西瓜",
            "url": "https://www.bilibili.com/toy/watermelon",
            "poster": "https://i0.hdslb.com/bfs/toy/poster.jpg",
            "category": "休闲",
            "author": "测试作者",
        }
        status, _, payload, _ = call("PUT", "/api/favorites/toy-001", fav_one, token=token1)
        item = (payload or {}).get("item") or {}
        tester.check(
            "PUT favorite -> 200 with full item",
            status == 200 and item.get("toy_id") == "toy-001" and item.get("title") == "合成大西瓜"
            and item.get("category") == "休闲" and item.get("author") == "测试作者" and item.get("created_at"),
            str(payload)[:300],
        )
        created_one = item.get("created_at")
        time.sleep(1.05)
        status, _, payload, _ = call("PUT", "/api/favorites/toy-001", {"title": "合成大西瓜 v2", "url": fav_one["url"]}, token=token1)
        tester.check(
            "PUT favorite upsert updates while keeping created_at",
            status == 200 and payload["item"]["title"] == "合成大西瓜 v2" and payload["item"]["created_at"] == created_one
            and payload["item"]["poster"] == "" and payload["item"]["category"] == "",
            str(payload)[:300],
        )
        call("PUT", "/api/favorites/toy-002", {"title": "第二款", "url": "https://example.com/toy2", "author": "作者二"}, token=token1)
        status, _, payload, _ = call("GET", "/api/favorites", token=token1)
        ids = [f["toy_id"] for f in payload["items"]]
        tester.check("GET favorites lists 2 items, newest first", status == 200 and ids == ["toy-002", "toy-001"], str(ids))
        special_id = "toy 中文:01"
        status, _, payload, _ = call(
            "PUT", "/api/favorites/" + urllib.parse.quote(special_id, safe=""),
            {"title": "特殊 ID", "url": "https://example.com/special"}, token=token1,
        )
        tester.check("favorite with unicode/space toy_id -> 200", status == 200 and payload["item"]["toy_id"] == special_id, str(status))
        call("DELETE", "/api/favorites/" + urllib.parse.quote(special_id, safe=""), token=token1)
        status, _, _, _ = call("PUT", "/api/favorites/toy-003", {"title": "缺 url"}, token=token1)
        tester.check("favorite missing url -> 400", status == 400, str(status))
        status, _, _, _ = call("PUT", "/api/favorites/cookie-toy", {"title": "Cookie 收藏", "url": "https://example.com/cookie"}, opener=cookie_client)
        status2, _, payload2, _ = call("GET", "/api/favorites", opener=cookie_client)
        tester.check(
            "cookie-authenticated write + read of favorites works through Toy Hub",
            status == 200 and status2 == 200 and any(f["toy_id"] == "cookie-toy" for f in payload2["items"]),
            "{} {}".format(status, status2),
        )
        call("DELETE", "/api/favorites/cookie-toy", opener=cookie_client)
        status, _, payload, _ = call("GET", "/api/favorites", token=token2)
        tester.check("another site account sees an empty favorites list (isolation)", status == 200 and payload["items"] == [], str(payload)[:200])
        call("DELETE", "/api/favorites/toy-001", token=token1)
        status, _, payload, _ = call("GET", "/api/favorites", token=token1)
        tester.check("delete favorite removes it", status == 200 and [f["toy_id"] for f in payload["items"]] == ["toy-002"], str(payload)[:200])
        call("DELETE", "/api/favorites/toy-002", token=token1)
        status, _, payload, _ = call("GET", "/api/favorites", token=token1)
        tester.check("favorites empty again", status == 200 and payload["items"] == [], str(payload)[:200])

        # ------------------------------------------------------------------ #
        tester.section("4. cloud saves keyed by site owner_key")
        cloud_one = {"version": 1, "score": 1200, "items": ["西瓜", "菠萝"]}
        status, _, payload, _ = call("PUT", "/api/cloud/toy-001", {"title": "我的存档", "data": cloud_one}, token=token1)
        tester.check(
            "PUT cloud -> 200 {toy_id,title,updated_at}",
            status == 200 and payload["item"]["toy_id"] == "toy-001" and payload["item"]["title"] == "我的存档"
            and payload["item"].get("updated_at") and set(payload["item"].keys()) == {"toy_id", "title", "updated_at"},
            str(payload)[:300],
        )
        status, _, payload, _ = call("GET", "/api/cloud", token=token1)
        listed = payload["items"][0] if payload.get("items") else {}
        tester.check(
            "GET /api/cloud lists size + updated_at",
            status == 200 and len(payload["items"]) == 1 and listed.get("title") == "我的存档" and listed.get("size", 0) > 0,
            str(payload)[:300],
        )
        status, _, payload, _ = call("GET", "/api/cloud/toy-001", token=token1)
        tester.check(
            "GET /api/cloud/<toy> returns the same JSON data",
            status == 200 and payload["item"]["data"] == cloud_one and payload["item"]["title"] == "我的存档",
            str(payload)[:300],
        )
        status, _, _, _ = call("PUT", "/api/cloud/toy-null", {"data": None}, token=token1)
        status2, _, payload2, _ = call("GET", "/api/cloud/toy-null", token=token1)
        tester.check("cloud accepts any JSON value (null, list, string, bool)", status == 200 and status2 == 200 and payload2["item"]["data"] is None, str(payload2)[:200])
        status, _, _, _ = call("PUT", "/api/cloud/toy-null", {"title": "数组", "data": [1, 2, {"a": True}]}, token=token1)
        _, _, payload2, _ = call("GET", "/api/cloud/toy-null", token=token1)
        tester.check("cloud accepts arrays and keeps title on update", status == 200 and payload2["item"]["data"] == [1, 2, {"a": True}] and payload2["item"]["title"] == "数组", str(payload2)[:200])
        status, _, _, _ = call("PUT", "/api/cloud/toy-null", {"title": "字符串"}, token=token1)
        tester.check("cloud PUT missing data -> 400", status == 400, str(status))
        status, _, payload, _ = call("PUT", "/api/cloud/toy-big", {"data": "x" * (1024 * 1024)}, token=token1)
        tester.check("cloud over 1 MB serialized -> 413", status == 413 and payload.get("ok") is False, "{} {}".format(status, str(payload)[:120]))
        status, _, _, _ = call("GET", "/api/cloud/no-such-save", token=token1)
        tester.check("GET missing cloud save -> 404", status == 404, str(status))
        call("PUT", "/api/cloud/toy-empty-title", {"data": {"k": 1}}, token=token1)
        _, _, payload2, _ = call("GET", "/api/cloud/toy-empty-title", token=token1)
        tester.check("cloud title defaults to toy_id", payload2["item"]["title"] == "toy-empty-title", str(payload2)[:200])
        for toy in ("toy-null", "toy-empty-title"):
            call("DELETE", "/api/cloud/" + toy, token=token1)
        status, _, _, _ = call("DELETE", "/api/cloud/toy-001", token=token1)
        status2, _, _, _ = call("GET", "/api/cloud/toy-001", token=token1)
        tester.check("DELETE cloud removes it (detail -> 404)", status == 200 and status2 == 404, "{} {}".format(status, status2))
        status, _, payload, _ = call("GET", "/api/cloud", token=token1)
        tester.check("cloud list empty again", payload["items"] == [], str(payload)[:200])

        # ------------------------------------------------------------------ #
        tester.section("5. independent Bilibili identity issued by /api/bili/login")
        status, _, payload, _ = call(
            "POST", "/api/bili/login",
            {"mid": 900001, "uname": "BiliSolo", "face": "https://i0.hdslb.com/bfs/face/bili.jpg", "level": 5},
        )
        bili_token = payload["token"]
        tester.check(
            "bili login creates a standalone Bilibili identity (owner b:<mid>)",
            status == 200 and payload["auth_kind"] == "bili" and payload["owner_key"] == "b:900001"
            and payload["user"]["mid"] == "900001" and payload["user"]["uname"] == "BiliSolo"
            and payload["user"]["display_name"] == "BiliSolo" and not payload["user"].get("email")
            and payload["bili"]["level"] == 5,
            str(payload)[:400],
        )
        bili_created = payload["bili"]["created_at"]
        status, _, me, _ = call("GET", "/api/auth/me", token=bili_token)
        tester.check(
            "bili token as Bearer resolves to the standalone Bilibili identity",
            status == 200 and me["auth_kind"] == "bili" and me["owner_key"] == "b:900001"
            and me["via"] == "bili_token" and me["user"]["mid"] == "900001"
            and len(me["bili_links"]) == 1 and me["bili_links"][0]["uname"] == "BiliSolo"
            and me["favorites_count"] == 0 and me["cloud_count"] == 0,
            str(me)[:400],
        )
        status, _, me, _ = call("GET", "/api/auth/me", headers={"X-Bili-Token": bili_token})
        tester.check("X-Bili-Token header also authenticates", status == 200 and me["user"]["mid"] == "900001", str(status))
        status, _, me, _ = call("GET", "/api/auth/me", token=token1)
        tester.check(
            "the SSO email account does NOT see the standalone Bilibili identity yet",
            status == 200 and me["bili_links"] == [] and me["favorites_count"] == 0 and me["cloud_count"] == 0,
            str(me)[:200],
        )
        status, _, payload2, _ = call("POST", "/api/bili/login", {"mid": "900001", "uname": "BiliSolo2", "level": "6"})
        tester.check(
            "repeated bili login returns the same token and updates uname/level",
            status == 200 and payload2["token"] == bili_token and payload2["owner_key"] == "b:900001"
            and payload2["user"]["uname"] == "BiliSolo2" and payload2["bili"]["uname"] == "BiliSolo2"
            and payload2["bili"]["level"] == 6 and payload2["bili"]["created_at"] == bili_created,
            str(payload2)[:300],
        )
        call("PUT", "/api/favorites/toy-b-fav", {"title": "B站独有收藏", "url": "https://example.com/b"}, token=bili_token)
        call("PUT", "/api/cloud/toy-b-only", {"title": "B站独有", "data": {"x": 1}}, token=bili_token)
        _, _, me, _ = call("GET", "/api/auth/me", token=bili_token)
        tester.check("standalone Bilibili identity owns its own data", status == 200 and me["favorites_count"] == 1 and me["cloud_count"] == 1, str(me)[:200])
        status, _, payload, _ = call("POST", "/api/bili/link", {"mid": "900001", "uname": "Hijack"}, token=bili_token)
        tester.check("Bilibili-only token calling /api/bili/link -> 403 (site login required)", status == 403, "{} {}".format(status, str(payload)[:120]))
        status, _, payload, _ = call("DELETE", "/api/bili/link/900001", token=bili_token)
        tester.check("Bilibili-only token calling unlink -> 403", status == 403, "{} {}".format(status, str(payload)[:120]))
        status, _, _, _ = call("GET", "/api/auth/me", headers={"X-Bili-Token": "not-a-bili-token"})
        tester.check("unknown X-Bili-Token -> 401", status == 401, str(status))

        # ------------------------------------------------------------------ #
        tester.section("6. bind / merge: standalone Bilibili identity -> site account")
        call("PUT", "/api/favorites/toy-u-fav", {"title": "站点独有收藏", "url": "https://example.com/u"}, token=token1)
        call("PUT", "/api/favorites/toy-fav-conflict", {"title": "邮箱版收藏", "url": "https://example.com/conflict"}, token=token1)
        call("PUT", "/api/favorites/toy-fav-conflict", {"title": "B站版收藏", "url": "https://example.com/conflict-b"}, token=bili_token)
        call("PUT", "/api/cloud/toy-shared", {"title": "共享存档", "data": {"from": "email"}}, token=token1)
        call("PUT", "/api/cloud/toy-shared", {"title": "共享存档", "data": {"from": "bili"}}, token=bili_token)
        call("PUT", "/api/cloud/toy-newer-source", {"title": "较新来源", "data": {"from": "email-old"}}, token=token1)
        call("PUT", "/api/cloud/toy-newer-source", {"title": "较新来源", "data": {"from": "bili-new"}}, token=bili_token)
        call("PUT", "/api/cloud/toy-u-only", {"title": "站点独有", "data": {"y": 2}}, token=token1)
        # Site account's shared save is newer (email wins); its other save is older (bili wins).
        db_exec("UPDATE cloud_saves SET updated_at = '2030-01-01T00:00:00Z' WHERE owner_key = ? AND toy_id = 'toy-shared'", (owner1,))
        db_exec("UPDATE cloud_saves SET updated_at = '2000-01-01T00:00:00Z' WHERE owner_key = ? AND toy_id = 'toy-newer-source'", (owner1,))

        status, _, payload, _ = call(
            "POST", "/api/bili/link",
            {"mid": "900001", "uname": "BiliSoloBound", "face": "https://i0.hdslb.com/bfs/face/bili.jpg", "level": 6},
            token=token1,
        )
        tester.check(
            "POST /api/bili/link (SSO Bearer) merges and keeps the same bili_token",
            status == 200 and payload["bili_token"] == bili_token and payload["owner_key"] == owner1
            and payload["bili"]["mid"] == "900001" and payload["bili"]["uname"] == "BiliSoloBound"
            and payload["bili"]["level"] == 6 and payload["bili"]["created_at"] == bili_created,
            str(payload)[:300],
        )
        status, _, me, _ = call("GET", "/api/auth/me", token=token1)
        tester.check(
            "after merge: site SSO identity sees 1 Bilibili link, 3 favorites, 4 cloud saves",
            status == 200 and me["auth_kind"] == "email" and me["owner_key"] == owner1
            and me["user"]["email"] == "alpha@example.com" and me["user"]["nickname"] == "Alpha"
            and [b["mid"] for b in me["bili_links"]] == ["900001"] and me["favorites_count"] == 3 and me["cloud_count"] == 4,
            str(me)[:400],
        )
        status, _, me_b, _ = call("GET", "/api/auth/me", token=bili_token)
        tester.check(
            "after merge: the SAME bili token resolves to the site account (u:<id>)",
            status == 200 and me_b["auth_kind"] == "email" and me_b["via"] == "bili_token" and me_b["owner_key"] == owner1
            and me_b["user"]["id"] == uid1 and me_b["user"]["email"] == "alpha@example.com"
            and me_b["user"]["nickname"] == "Alpha" and me_b["favorites_count"] == 3 and me_b["cloud_count"] == 4,
            str(me_b)[:400],
        )
        status, _, payload, _ = call("POST", "/api/bili/login", {"mid": "900001", "uname": "BiliSoloBound", "level": 6})
        tester.check(
            "bili login for a merged mid returns the same token and the site account",
            status == 200 and payload["token"] == bili_token and payload["auth_kind"] == "email"
            and payload["owner_key"] == owner1 and payload["user"]["id"] == uid1
            and payload["user"]["email"] == "alpha@example.com" and payload["user"]["nickname"] == "Alpha",
            str(payload)[:400],
        )

        _, _, payload, _ = call("GET", "/api/favorites", token=token1)
        fav_map = {f["toy_id"]: f for f in payload["items"]}
        tester.check(
            "favorites union: both sides present, conflict keeps the site account's entry",
            set(fav_map) == {"toy-u-fav", "toy-fav-conflict", "toy-b-fav"}
            and fav_map["toy-fav-conflict"]["title"] == "邮箱版收藏"
            and fav_map["toy-fav-conflict"]["url"] == "https://example.com/conflict",
            str(fav_map.get("toy-fav-conflict")),
        )
        _, _, payload, _ = call("GET", "/api/favorites", token=bili_token)
        tester.check("favorites visible through the merged bili token too", len(payload["items"]) == 3, str(len(payload["items"])))
        _, _, payload, _ = call("GET", "/api/cloud", token=token1)
        cloud_ids = sorted(c["toy_id"] for c in payload["items"])
        tester.check("cloud list after merge has all 4 saves", cloud_ids == ["toy-b-only", "toy-newer-source", "toy-shared", "toy-u-only"], str(cloud_ids))
        _, _, payload, _ = call("GET", "/api/cloud/toy-shared", token=token1)
        tester.check("cloud merge: same toy_id keeps the newer (site account) save", payload["item"]["data"] == {"from": "email"}, str(payload)[:200])
        _, _, payload, _ = call("GET", "/api/cloud/toy-newer-source", token=token1)
        tester.check("cloud merge: same toy_id keeps the newer (Bilibili) save when it is newer", payload["item"]["data"] == {"from": "bili-new"}, str(payload)[:200])
        _, _, payload, _ = call("GET", "/api/cloud/toy-b-only", token=bili_token)
        tester.check("cloud merge: Bilibili-only save is present for both identities", payload["item"]["data"] == {"x": 1}, str(payload)[:200])

        link_row = db_query("SELECT owner_key FROM bili_links WHERE mid = '900001'")
        leftovers_fav = db_query("SELECT COUNT(*) AS n FROM favorites WHERE owner_key = 'b:900001'")[0]["n"]
        leftovers_cloud = db_query("SELECT COUNT(*) AS n FROM cloud_saves WHERE owner_key = 'b:900001'")[0]["n"]
        tester.check(
            "DB: link moved to u:<id>, no data rows left under b:900001",
            link_row and link_row[0]["owner_key"] == owner1 and leftovers_fav == 0 and leftovers_cloud == 0,
            "{} {} {}".format(link_row, leftovers_fav, leftovers_cloud),
        )

        status, _, payload, _ = call(
            "POST", "/api/bili/link", {"mid": "900001", "uname": "Hijack", "level": 6}, token=token2
        )
        tester.check(
            "second SITE account linking the same mid -> 409 (no account merge)",
            status == 409 and payload.get("ok") is False and "其他站点账号" in payload.get("error", ""),
            "{} {}".format(status, str(payload)[:150]),
        )
        _, _, me, _ = call("GET", "/api/auth/me", token=token2)
        tester.check("conflicting link left account 2 untouched", me["bili_links"] == [] and me["favorites_count"] == 0 and me["cloud_count"] == 0, str(me)[:200])
        _, _, owner_check, _ = call("GET", "/api/auth/me", token=token1)
        tester.check("mid 900001 still belongs to account 1", [b["mid"] for b in owner_check["bili_links"]] == ["900001"] and owner_check["bili_links"][0]["uname"] == "BiliSoloBound", str(owner_check["bili_links"]))

        # A site account can hold several Bilibili identities; bind a second one
        # via the skylin_sso cookie (no Authorization header) to exercise cookie auth.
        status, _, payload, _ = call("POST", "/api/bili/login", {"mid": "900002", "uname": "SecondBili", "level": 4})
        second_token = payload["token"]
        call("PUT", "/api/favorites/toy-b2-fav", {"title": "B站二号收藏", "url": "https://example.com/b2"}, token=second_token)
        status, _, payload, _ = call(
            "POST", "/api/bili/link", {"mid": "900002", "uname": "SecondBiliLinked", "level": 5}, opener=cookie_client
        )
        tester.check(
            "cookie-authenticated POST /api/bili/link merges a second Bilibili identity -> 200",
            status == 200 and payload["bili_token"] == second_token and payload["owner_key"] == owner1,
            "{} {}".format(status, str(payload)[:200]),
        )
        _, _, me, _ = call("GET", "/api/auth/me", token=token1)
        tester.check(
            "site account now lists both Bilibili links and the merged favorite",
            sorted(b["mid"] for b in me["bili_links"]) == ["900001", "900002"] and me["favorites_count"] == 4,
            str([b["mid"] for b in me["bili_links"]]) + " / " + str(me["favorites_count"]),
        )
        _, _, me, _ = call("GET", "/api/auth/me", headers={"X-Bili-Token": second_token})
        tester.check("second bili token (X-Bili-Token) resolves to the same site account", status == 200 and me["owner_key"] == owner1 and me["auth_kind"] == "email", str(me)[:200])
        status, _, payload, _ = call("POST", "/api/bili/link", {"mid": "900002", "uname": "Hijack"}, token=token2)
        tester.check("mid 900002 now owned by a different site account -> 409", status == 409, str(status))
        status, _, payload, _ = call("POST", "/api/bili/link", {"mid": "900009", "uname": "Loop"}, token=bili_token)
        tester.check("merged Bilibili token cannot call /api/bili/link -> 403", status == 403, str(status))
        status, _, payload, _ = call("DELETE", "/api/bili/link/900001", token=bili_token)
        tester.check("merged Bilibili token cannot unlink (site login required) -> 403", status == 403, str(status))

        # ------------------------------------------------------------------ #
        tester.section("7. unlink, revocation, relink-as-new-identity")
        status, _, payload, _ = call("DELETE", "/api/bili/link/900001", token=token1)
        tester.check("DELETE /api/bili/link/<mid> with site auth -> 200", status == 200 and payload.get("ok") is True, str(payload)[:150])
        status, _, payload, _ = call("GET", "/api/auth/me", token=bili_token)
        tester.check("unlink revokes the removed bili token -> 401", status == 401, str(status))
        status, _, _, _ = call("GET", "/api/favorites", token=bili_token)
        tester.check("revoked bili token cannot read favorites -> 401", status == 401, str(status))
        _, _, me, _ = call("GET", "/api/auth/me", token=token1)
        tester.check(
            "site account keeps merged data and its other link after unlink",
            me["bili_links"] and [b["mid"] for b in me["bili_links"]] == ["900002"] and me["favorites_count"] == 4 and me["cloud_count"] == 4,
            str(me)[:300],
        )
        status, _, payload, _ = call("DELETE", "/api/bili/link/900001", token=token1)
        tester.check("DELETE unlink is idempotent -> 200", status == 200, str(status))
        status, _, payload, _ = call("DELETE", "/api/bili/link/900002", token=token2)
        tester.check("unlinking another site account's mid -> 409", status == 409, "{} {}".format(status, str(payload)[:120]))
        status, _, payload, _ = call("POST", "/api/bili/login", {"mid": "900001", "uname": "Relogin", "level": 1})
        tester.check(
            "after unlink, /api/bili/login creates a fresh standalone Bilibili identity",
            status == 200 and payload["token"] != bili_token and payload["auth_kind"] == "bili"
            and payload["owner_key"] == "b:900001" and payload["user"]["mid"] == "900001"
            and not payload["user"].get("email"),
            str(payload)[:300],
        )
        relogin_token = payload["token"]
        _, _, me, _ = call("GET", "/api/auth/me", token=relogin_token)
        tester.check("new standalone identity does not inherit merged data", me["favorites_count"] == 0 and me["cloud_count"] == 0, str(me)[:200])

        # ------------------------------------------------------------------ #
        tester.section("8. support config, public stats, misc API behaviour")
        status, _, payload, _ = call("GET", "/api/support")
        tester.check(
            "GET /api/support defaults: webpage author homepage, project_url '', bilibili space URL, optional message",
            status == 200 and payload.get("webpage") == "https://skylin.xin/" and payload.get("project_url") == ""
            and payload.get("bilibili") == "https://space.bilibili.com/3493273855330891/"
            and "不是使用条件" in payload.get("message", ""),
            str(payload),
        )
        support_path.write_text(
            json.dumps(
                {
                    "webpage": "https://example.com/author",
                    "project_url": "https://example.com/repo",
                    "bilibili": "https://space.bilibili.com/123",
                    "message": "自定义支持文案：支持完全可选。",
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        status, _, payload, _ = call("GET", "/api/support")
        tester.check(
            "support.json is read at request time (webpage/project_url/bilibili/message)",
            status == 200 and payload.get("webpage") == "https://example.com/author"
            and payload.get("project_url") == "https://example.com/repo"
            and payload.get("bilibili") == "https://space.bilibili.com/123"
            and payload.get("message", "").startswith("自定义支持文案"),
            str(payload),
        )
        support_path.write_text("{ not valid json", encoding="utf-8")
        status, _, payload, _ = call("GET", "/api/support")
        tester.check(
            "broken support.json falls back to defaults",
            status == 200 and payload.get("webpage") == "https://skylin.xin/" and payload.get("project_url") == ""
            and payload.get("bilibili") == "https://space.bilibili.com/3493273855330891/",
            str(payload),
        )
        support_path.unlink()

        status, _, payload, _ = call("GET", "/api/stats")
        db_counts = {
            "users": db_query("SELECT COUNT(*) AS n FROM email_users")[0]["n"]
            + db_query("SELECT COUNT(*) AS n FROM bili_links WHERE owner_key LIKE 'b:%'")[0]["n"],
            "favorites": db_query("SELECT COUNT(*) AS n FROM favorites")[0]["n"],
            "cloud_saves": db_query("SELECT COUNT(*) AS n FROM cloud_saves")[0]["n"],
            "bili_links": db_query("SELECT COUNT(*) AS n FROM bili_links")[0]["n"],
        }
        tester.check(
            "GET /api/stats matches the database",
            status == 200 and all(payload.get(key) == value for key, value in db_counts.items()),
            "{} vs {}".format(payload, db_counts),
        )

        status, _, _, _ = call("GET", "/api/no-such-endpoint")
        tester.check("unknown API endpoint -> 404 JSON", status == 404, str(status))
        status, _, _, _ = call("POST", "/api/favorites", {"title": "x", "url": "y"}, token=token1)
        tester.check("wrong method on known route -> 405", status == 405, str(status))
        status, _, _, _ = call("GET", "/api/bili/link")
        tester.check("GET on POST-only route -> 405", status == 405, str(status))
        status, headers, _, _ = call("GET", "/api/does-not-exist")
        tester.check("API 404 carries CORS header", headers.get("Access-Control-Allow-Origin") == "*")
        status, _, payload, text = call("GET", "/api/auth/me", token=token1)
        tester.check("API responses never include password hashes", "pbkdf2" not in text and "password_hash" not in text, text[:100])
        status, _, payload, _ = call("PUT", "/api/cloud/" + urllib.parse.quote("cloud 中文", safe=""), {"data": {"a": 1}}, token=token1)
        status2, _, _, _ = call("GET", "/api/cloud/" + urllib.parse.quote("cloud 中文", safe=""), token=token1)
        tester.check("cloud toy_id with unicode is URL-safe", status == 200 and status2 == 200, "{} {}".format(status, status2))
        status, _, payload, _ = call("GET", "/api/health")
        tester.check("server still healthy", status == 200 and payload.get("ok") is True, str(status))

        # ------------------------------------------------------------------ #
        tester.section("9. Toy 广场 proxy (fake Bilibili upstream)")
        status, headers, payload, _ = call("GET", "/api/toys")
        tester.check(
            "GET /api/toys -> 200 public JSON",
            status == 200 and payload.get("ok") is True,
            "{} {}".format(status, str(payload)[:120]),
        )
        tester.check(
            "toy plaza defaults: category ALL, page 1, 24/page",
            payload.get("mode") == "category" and payload.get("category") == "ALL"
            and payload.get("page") == 1 and payload.get("page_size") == 24,
            str(payload)[:150],
        )
        items = payload.get("items") or []
        tester.check(
            "toy plaza returns normalized public items",
            len(items) == 24
            and all(field in items[0] for field in ("id", "title", "url", "poster_url", "category", "author", "play_count")),
            str(items[:1]),
        )
        tester.check(
            "toy plaza total/has_more",
            payload.get("total") == 30 and payload.get("has_more") is True,
            str(payload)[:150],
        )
        first_id = items[0]["id"]
        status, _, page2, _ = call("GET", "/api/toys?mode=category&category=ALL&page=2&page_size=6")
        tester.check(
            "toy plaza pagination",
            status == 200 and len(page2.get("items") or []) == 6
            and page2["items"][0]["id"] != first_id and page2.get("has_more") is True,
            str(status),
        )
        status, _, game, _ = call("GET", "/api/toys?mode=category&category=GAME&page=1&page_size=50")
        tester.check(
            "toy plaza category filter",
            status == 200 and bool(game.get("items"))
            and all(item["category"] == "GAME" for item in game["items"]),
            str(status),
        )
        with bili.lock:
            upstream_paths = list(bili.requests)
        tester.check(
            "proxy forwards category/page/size to Bilibili",
            any("/x/toy/plaza/category" in path and "category=GAME" in path and "ps=48" in path
                for path in upstream_paths),
            str(upstream_paths[-3:]),
        )
        status, _, found, _ = call("GET", "/api/toys?mode=search&keyword=Toy%2030&page=1&page_size=24")
        tester.check(
            "toy plaza search",
            status == 200 and found.get("total") == 1 and found["items"][0]["title"].startswith("Toy 30"),
            str(found.get("total")),
        )
        status, _, rec, _ = call("GET", "/api/toys?mode=recommend&page=1")
        tester.check(
            "toy plaza recommend",
            status == 200 and len(rec.get("items") or []) == 12 and rec.get("has_more") is True,
            str(status),
        )
        status, _, weekly, _ = call("GET", "/api/toys?mode=weekly")
        tester.check(
            "toy plaza weekly",
            status == 200 and weekly.get("edition_no") == 7
            and len(weekly.get("items") or []) == 5 and weekly.get("has_more") is False,
            str(status),
        )
        status, _, err, _ = call("GET", "/api/toys?mode=search&keyword=__error__")
        tester.check(
            "toy plaza upstream failure -> 502 JSON",
            status == 502 and err.get("ok") is False,
            "{} {}".format(status, str(err)[:120]),
        )
        status, _, bad, _ = call("GET", "/api/toys?mode=category&category=NOPE")
        tester.check("toy plaza invalid category -> 400", status == 400 and bad.get("ok") is False, str(status))
        status, _, bad, _ = call("GET", "/api/toys?mode=NOPE")
        tester.check("toy plaza invalid mode -> 400", status == 400 and bad.get("ok") is False, str(status))
        status, _, bad, _ = call("GET", "/api/toys?mode=search")
        tester.check("toy plaza search without keyword -> 400", status == 400 and bad.get("ok") is False, str(status))
        status, headers, _, _ = call("GET", "/api/toys")
        tester.check(
            "toy plaza has CORS and no-store",
            headers.get("Access-Control-Allow-Origin") == "*" and headers.get("Cache-Control") == "no-store",
        )
        tester.check(
            "toy plaza exposes web-runner play_path",
            items[0].get("slug") == "test1" and items[0].get("play_path") == "play/test1/71000000000000-v1/",
            str(items[:1]),
        )

        # ------------------------------------------------------------------ #
        tester.section("9b. web Toy runner (proxied inner page + adapter)")
        play_root = "/play/test1/71000000000000-v1/"
        status, headers, _, shell = call("GET", play_root)
        tester.check(
            "GET /play/.../ serves the same-origin Toy shell",
            status == 200 and "<iframe" in shell and './index.html' in shell
            and 'sandbox="' in shell and "allow-same-origin" in shell
            and "toy-loading" in shell and "play-shell.js" in shell
            and "frame-src 'self'" in (headers.get("Content-Security-Policy") or ""),
            "{} {}".format(status, shell[:180]),
        )
        status, headers, _, inner = call("GET", play_root + "index.html")
        tester.check(
            "inner Toy page is served with the web adapter and no official SDK",
            status == 200 and "play-shim.js" in inner and "window.__TOY_WEB__" in inner
            and "FAKE_TOY" in inner and "toy-sdk.js" not in inner
            and "window.location.replace" not in inner
            and "script-src 'self' 'unsafe-inline'" in (headers.get("Content-Security-Policy") or ""),
            "{} {}".format(status, inner[:240]),
        )
        status, headers, _, asset = call("GET", play_root + "assets/app.js")
        tester.check(
            "proxy decompresses upstream gzip assets",
            status == 200 and "__fakeToyLoaded" in asset
            and (headers.get("Content-Encoding") or "") == "",
            "{} {} enc={}".format(status, asset[:80], headers.get("Content-Encoding")),
        )
        gzip_request = urllib.request.Request(
            BASE + play_root + "assets/app.js",
            headers={"Accept-Encoding": "gzip"},
            method="GET",
        )
        with urllib.request.urlopen(gzip_request, timeout=25) as response:
            gzip_encoding = response.headers.get("Content-Encoding") or ""
            gzip_raw = response.read()
        tester.check(
            "proxy passes upstream gzip through to gzip-capable clients",
            gzip_encoding == "gzip"
            and "__fakeToyLoaded" in gzip.decompress(gzip_raw).decode("utf-8", "replace"),
            "enc={} bytes={}".format(gzip_encoding, len(gzip_raw)),
        )
        hashed_request = urllib.request.Request(
            BASE + play_root + "assets/app-1234abcd.js",
            headers={"Accept-Encoding": "gzip"},
            method="GET",
        )
        with urllib.request.urlopen(hashed_request, timeout=25) as response:
            hashed_encoding = response.headers.get("Content-Encoding") or ""
            hashed_cache = response.headers.get("Cache-Control") or ""
            hashed_raw = response.read()
        tester.check(
            "content-hashed Toy assets are cached immutably and still gzip-encoded",
            hashed_encoding == "gzip" and "immutable" in hashed_cache
            and b"fakeHashedAsset" in gzip.decompress(hashed_raw),
            "enc={} cache={}".format(hashed_encoding, hashed_cache),
        )
        hdr_request = urllib.request.Request(
            BASE + play_root + "assets/terrain-1234abcd.hdr",
            headers={"Accept-Encoding": "gzip"},
            method="GET",
        )
        with urllib.request.urlopen(hdr_request, timeout=25) as response:
            hdr_encoding = response.headers.get("Content-Encoding") or ""
            hdr_raw = response.read()
        tester.check(
            "compressible binary Toy assets such as .hdr are gzip-encoded",
            hdr_encoding == "gzip" and gzip.decompress(hdr_raw).startswith(b"HDR!"),
            "enc={} bytes={}".format(hdr_encoding, len(hdr_raw)),
        )
        status, headers, _, shim = call("GET", play_root + "__toyhub/play-shim.js?v=1")
        tester.check(
            "web adapter is served from the proxied path",
            status == 200 and "window.toy" in shim and "getAuthorRelation" in shim
            and "B 站未登录" in shim and "static.geetest.com" in shim,
            "{} {}".format(status, shim[:120]),
        )
        status, _, _, shell_js = call("GET", play_root + "__toyhub/play-shell.js")
        tester.check(
            "shell loading fallback script is served and clears the overlay",
            status == 200 and "toy-loading" in shell_js and "addEventListener('load'" in shell_js,
            "{} {}".format(status, shell_js[:120]),
        )
        status, _, _, _ = call("GET", play_root + "%2e%2e/%2e%2e/secret")
        tester.check("play proxy rejects path traversal", status == 404, str(status))
        status, _, _, _ = call("GET", play_root + "assets/missing.js")
        tester.check("missing Toy asset -> 404", status == 404, str(status))
        with bili.lock:
            route_requests = list(bili.requests)
        tester.check(
            "runner resolves the authoritative inner build from Bilibili's outer page",
            any(path.startswith("/outer/toy/test1/index.html") for path in route_requests)
            and any("71000000000000-v77/index.html" in path for path in route_requests),
            str(route_requests[-6:]),
        )
        status, _, _, gated_inner = call("GET", "/play/gated/777-v10/index.html")
        tester.check(
            "login-gated Toy falls back to its public unversioned entry",
            status == 200 and "FAKE_GATED" in gated_inner and "play-shim.js" in gated_inner
            and '"source": "unversioned"' in gated_inner and "toy-sdk.js" not in gated_inner,
            "{} {}".format(status, gated_inner[:220]),
        )
        status, _, _, gated_asset = call("GET", "/play/gated/777-v10/game.js")
        tester.check(
            "unversioned fallback assets are mapped from the same public entry",
            status == 200 and "__fakeGatedGame" in gated_asset,
            "{} {}".format(status, gated_asset[:80]),
        )
        status, _, _, redirected_inner = call("GET", "/play/redirected/999-v10/index.html")
        tester.check(
            "login-gated Toy follows its public versioned redirect to the real build",
            status == 200 and "FAKE_REDIRECTED" in redirected_inner
            and "play-shim.js" in redirected_inner and '"source": "versioned"' in redirected_inner
            and "toy-sdk.js" not in redirected_inner,
            "{} {}".format(status, redirected_inner[:220]),
        )
        status, _, _, redirected_asset = call("GET", "/play/redirected/999-v10/assets/app.js")
        tester.check(
            "versioned redirect builds map assets from the redirected prefix",
            status == 200 and "__fakeRedirected" in redirected_asset,
            "{} {}".format(status, redirected_asset[:80]),
        )
        status, _, _, blocked_inner = call("GET", "/play/blocked/888-v10/index.html")
        tester.check(
            "truly login-gated Toy gets an explanatory page instead of a broken iframe",
            status == 200 and "暂时无法在网页启动器运行" in blocked_inner
            and "在 B 站打开" in blocked_inner,
            "{} {}".format(status, blocked_inner[:160]),
        )

        # ------------------------------------------------------------------ #
        tester.section("9c. web Bilibili password login (fake passport)")
        status, _, cap, _ = call("GET", "/api/bili/web/captcha")
        tester.check(
            "GET /api/bili/web/captcha returns Geetest params",
            status == 200 and cap.get("ok") is True and cap.get("gt") == "fake-gt"
            and cap.get("challenge") == "fake-challenge" and cap.get("token") == "fake-captcha-token",
            str(cap)[:200],
        )
        bad_login = {
            "username": "fakeuser",
            "password": "not-a-real-password",
            "token": "fake-captcha-token",
            "challenge": "fake-challenge",
            "validate": "bad",
            "seccode": "bad|jordan",
        }
        status, _, payload, _ = call("POST", "/api/bili/web/login", bad_login)
        tester.check(
            "bad Geetest result -> 401 and a readable error",
            status == 401 and payload.get("ok") is False and "验证码" in payload.get("error", ""),
            "{} {}".format(status, str(payload)[:160]),
        )

        bili_jar = http.cookiejar.CookieJar()
        bili_client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(bili_jar))
        good_login = dict(bad_login)
        good_login["validate"] = "good"
        good_login["seccode"] = "good|jordan"
        status, headers, payload, text = call("POST", "/api/bili/web/login", good_login, opener=bili_client)
        set_cookie = headers.get("Set-Cookie") or ""
        tester.check(
            "valid web Bilibili login -> 200 + Toy Hub HttpOnly session cookie",
            status == 200 and payload.get("ok") is True and payload.get("auth_kind") == "bili"
            and payload.get("owner_key") == "b:777001" and payload.get("bili", {}).get("uname") == "WebBili"
            and "toyhub_bili=" in set_cookie and "HttpOnly" in set_cookie and "Max-Age=15552000" in set_cookie,
            "{} {}".format(status, str(payload)[:260]),
        )
        tester.check(
            "web login response never exposes password or Bilibili SESSDATA",
            "not-a-real-password" not in text and "web-sess" not in text and "SESSDATA" not in text,
            text[:200],
        )
        rows = db_query("SELECT * FROM bili_links WHERE mid = '777001'")
        tester.check(
            "server stores only the public Bilibili profile, not password/cookies",
            len(rows) == 1 and rows[0]["uname"] == "WebBili" and "not-a-real-password" not in json.dumps(rows[0])
            and "SESSDATA" not in json.dumps(rows[0]),
            str(rows)[:300],
        )
        status, _, me, _ = call("GET", "/api/auth/me", opener=bili_client)
        tester.check(
            "Toy Hub session cookie authenticates as the Bilibili identity",
            status == 200 and me.get("auth_kind") == "bili" and me.get("owner_key") == "b:777001"
            and me.get("via") == "bili_cookie" and me.get("bili", {}).get("mid") == "777001"
            and me.get("user", {}).get("uname") == "WebBili",
            "{} {}".format(status, str(me)[:300]),
        )
        status, _, payload, _ = call("POST", "/api/bili/web/login", {
            **good_login,
            "username": "blocked@example.com",
        })
        tester.check(
            "Bilibili risk-control status=2 -> 403 with a clear message",
            status == 403 and "手机号" in payload.get("error", ""),
            "{} {}".format(status, str(payload)[:160]),
        )
        status, _, payload, _ = call("POST", "/api/bili/web/logout", opener=bili_client)
        status2, _, _, _ = call("GET", "/api/auth/me", opener=bili_client)
        tester.check(
            "POST /api/bili/web/logout clears the Bilibili web session",
            status == 200 and status2 == 401, "{} {}".format(status, status2),
        )

        site_jar = http.cookiejar.CookieJar()
        site_client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(site_jar))
        status, _, gamma, _ = call(
            "POST", "/api/auth/register",
            {"email": "gamma@example.com", "nickname": "Gamma", "password": "secret789"},
            base=fake.base,
        )
        tester.check("fake chat-app can register gamma", status == 200 and gamma.get("token"), str(status))
        call(
            "POST", "/api/auth/login",
            {"email": "gamma@example.com", "password": "secret789"},
            base=fake.base, opener=site_client,
        )
        status, _, payload, _ = call("POST", "/api/bili/web/login", good_login, opener=site_client)
        status2, _, me, _ = call("GET", "/api/auth/me", opener=site_client)
        tester.check(
            "web Bilibili login while a site account is signed in merges automatically",
            status == 200 and payload.get("auth_kind") == "email" and payload.get("owner_key") == "u:{}".format(gamma["user"]["id"])
            and status2 == 200 and me.get("auth_kind") == "email" and me.get("via") == "bili_cookie"
            and me.get("owner_key") == "u:{}".format(gamma["user"]["id"])
            and me.get("bili", {}).get("mid") == "777001",
            "{} {} / {} {}".format(status, str(payload)[:180], status2, str(me)[:180]),
        )
        status, headers, payload, _ = call("POST", "/api/bili/web/login", good_login, opener=cookie_client)
        tester.check(
            "web Bilibili login for a mid owned by another site account -> 409 without switching session",
            status == 409 and "toyhub_bili=" not in (headers.get("Set-Cookie") or "")
            and payload.get("ok") is False,
            "{} {}".format(status, str(payload)[:200]),
        )
        status, _, _, _ = call("DELETE", "/api/bili/link/777001", opener=site_client)
        tester.check(
            "a merged browser session can unbind using its site cookie",
            status == 200, str(status),
        )

        # ------------------------------------------------------------------ #
        tester.section("9d. web Bilibili SMS + QR login (fake passport)")
        sms_send = {
            "cid": 1,
            "tel": "13800138000",
            "token": "fake-captcha-token",
            "challenge": "fake-challenge",
            "validate": "good",
            "seccode": "good|jordan",
        }
        status, _, payload, _ = call("POST", "/api/bili/web/sms/send", sms_send)
        tester.check(
            "SMS send returns a Bilibili captcha_key",
            status == 200 and payload.get("ok") is True and payload.get("captcha_key") == "fake-sms-key",
            "{} {}".format(status, str(payload)[:160]),
        )
        status, _, payload, _ = call("POST", "/api/bili/web/sms/send", {**sms_send, "tel": "1002"})
        tester.check(
            "SMS invalid phone -> 400",
            status == 400 and payload.get("ok") is False,
            "{} {}".format(status, str(payload)[:160]),
        )
        sms_jar = http.cookiejar.CookieJar()
        sms_client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(sms_jar))
        sms_body = {"cid": 1, "tel": "13800138000", "code": "123456", "captcha_key": "fake-sms-key"}
        status, _, payload, _ = call("POST", "/api/bili/web/sms/login", {**sms_body, "code": "000000"}, opener=sms_client)
        tester.check(
            "SMS wrong code -> 401",
            status == 401 and "验证码" in payload.get("error", ""),
            "{} {}".format(status, str(payload)[:160]),
        )
        status, headers, payload, _ = call("POST", "/api/bili/web/sms/login", sms_body, opener=sms_client)
        tester.check(
            "SMS login -> 200 + HttpOnly Toy Hub session",
            status == 200 and payload.get("auth_kind") == "bili" and payload.get("owner_key") == "b:777001"
            and payload.get("bili", {}).get("uname") == "WebBili"
            and "toyhub_bili=" in (headers.get("Set-Cookie") or ""),
            "{} {}".format(status, str(payload)[:200]),
        )
        status, _, me, _ = call("GET", "/api/auth/me", opener=sms_client)
        tester.check("SMS login session resolves to the Bilibili identity", status == 200 and me.get("owner_key") == "b:777001", str(status))
        call("POST", "/api/bili/web/logout", opener=sms_client)

        status, _, qr, _ = call("GET", "/api/bili/web/qrcode")
        tester.check(
            "QR generate returns url + qrcode_key",
            status == 200 and qr.get("ok") is True and qr.get("qrcode_key")
            and qr.get("url", "").startswith("https://passport.bilibili.com/"),
            "{} {}".format(status, str(qr)[:160]),
        )
        status, _, payload, _ = call("GET", "/api/bili/web/qrcode/poll?qrcode_key=" + qr["qrcode_key"])
        tester.check(
            "QR poll pending state",
            status == 200 and payload.get("ok") is True and payload.get("status") == "pending",
            "{} {}".format(status, str(payload)[:120]),
        )
        status, _, payload, _ = call("GET", "/api/bili/web/qrcode/poll?qrcode_key=scannedkey0000000000000000000000")
        tester.check("QR poll scanned state", status == 200 and payload.get("status") == "scanned", str(payload)[:100])
        status, _, payload, _ = call("GET", "/api/bili/web/qrcode/poll?qrcode_key=expiredkey0000000000000000000000")
        tester.check("QR poll expired state", status == 200 and payload.get("status") == "expired", str(payload)[:100])
        status, _, payload, _ = call("GET", "/api/bili/web/qrcode/poll?qrcode_key=short")
        tester.check("QR invalid key -> 400", status == 400, str(status))
        qr_jar = http.cookiejar.CookieJar()
        qr_client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(qr_jar))
        status, headers, payload, _ = call(
            "GET", "/api/bili/web/qrcode/poll?qrcode_key=successkey0000000000000000000000", opener=qr_client
        )
        tester.check(
            "QR poll success -> 200 + session cookie",
            status == 200 and payload.get("status") == "success" and payload.get("auth_kind") == "bili"
            and "toyhub_bili=" in (headers.get("Set-Cookie") or ""),
            "{} {}".format(status, str(payload)[:200]),
        )
        status, _, me, _ = call("GET", "/api/auth/me", opener=qr_client)
        tester.check("QR login session resolves to the Bilibili identity", status == 200 and me.get("owner_key") == "b:777001", str(status))

        # ------------------------------------------------------------------ #
        tester.section("10. site account centre unavailable")
        fake.stop()
        status, _, payload, _ = call("GET", "/api/auth/me", token=token1)
        tester.check(
            "SSO Bearer cannot be validated while chat-app is down -> 503 (not a silent 401/200)",
            status == 503 and payload.get("ok") is False and "站点账户服务" in payload.get("error", ""),
            "{} {}".format(status, str(payload)[:150]),
        )
        status, _, _, _ = call("GET", "/api/auth/me", opener=cookie_client)
        tester.check("SSO cookie path also reports 503 while chat-app is down", status == 503, str(status))
        status, _, _, _ = call("GET", "/api/favorites", token=token1)
        tester.check("data endpoints needing SSO validation report 503 while chat-app is down", status == 503, str(status))
        status, _, me, _ = call("GET", "/api/auth/me", token=second_token)
        tester.check(
            "a merged Bilibili token still works without chat-app (resolved from Toy Hub data + cache)",
            status == 200 and me["auth_kind"] == "email" and me["owner_key"] == owner1
            and me["user"]["email"] == "alpha@example.com" and me["user"]["nickname"] == "Alpha",
            "{} {}".format(status, str(me)[:250]),
        )
        status, _, me, _ = call("GET", "/api/auth/me", token=relogin_token)
        tester.check("a standalone Bilibili token also still works without chat-app", status == 200 and me["owner_key"] == "b:900001", str(status))
        status, _, payload, _ = call("POST", "/api/bili/link", {"mid": "900005", "uname": "Offline"}, token=token1)
        tester.check("binding while chat-app is down -> 503", status == 503, str(status))
        passed = True

    finally:
        try:
            bili.stop()
        except Exception:
            pass
        try:
            fake.stop()
        except Exception:
            pass
        server.terminate()
        try:
            server.wait(timeout=8)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=8)
        log_handle.close()
        if not passed:
            print("\n---- server log (tail) ----")
            try:
                lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
                print("\n".join(lines[-40:]))
            except OSError:
                pass
        shutil.rmtree(temp_root, ignore_errors=True)

    print("\n==================================================")
    print("RESULT: {} passed, {} failed".format(tester.passed, tester.failed))
    if tester.failed:
        print("Failed checks:")
        for name in tester.failures:
            print("  - {}".format(name))
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
