"""Optional API keys.

No key file -> the server is open (one loud line at start). A key file -> Bearer keys are required on
every route except /health. A key file that cannot be used closes the server, never opens it.
The file is re-read whenever its modified time changes, so key edits need no restart.
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import threading
from typing import Optional

log = logging.getLogger("echo_server.auth")

UNAUTHORIZED_BODY = b'{"error":"Invalid or missing API key"}'
OPEN_PATHS = ("/health",)


class KeyStore:
    """mode: "off" (no file), "on" (keys loaded), "closed" (file there but unusable)."""

    def __init__(self, path: str):
        self.path = path
        self._lock = threading.Lock()
        self._stamp: object = "unset"      # (mtime_ns, size) | None (no file) | "unset"
        self._keys: list[tuple[str, str]] = []
        self.mode = "off"
        self.refresh(first=True)

    def refresh(self, first: bool = False) -> None:
        try:
            st = os.stat(self.path)
            stamp: object = (st.st_mtime_ns, st.st_size)
        except FileNotFoundError:
            stamp = None
        except OSError as e:
            stamp = ("error", str(e))
        with self._lock:
            if stamp == self._stamp:
                return
            self._stamp = stamp
            self._load(stamp, first)

    def _load(self, stamp: object, first: bool = False) -> None:
        before = self.mode
        self._keys = []
        if stamp is None:
            self.mode = "off"
            if first:
                log.warning("keys: OFF - no key file at %s, anyone who can reach this server can use it", self.path)
            elif before != "off":
                log.warning("keys: OFF - the key file %s is gone, the server is now open", self.path)
            return
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
            entries = data["keys"]
            keys = [(str(k["key"]), str(k.get("name") or "unnamed"))
                    for k in entries if isinstance(k, dict) and k.get("active") and k.get("key")]
        except Exception as e:  # unreadable, bad JSON, wrong shape
            self.mode = "closed"
            log.error("keys: CLOSED - cannot use %s (%s). Every request will be refused until it is fixed.",
                      self.path, e)
            return
        if not keys:
            self.mode = "closed"
            log.error("keys: CLOSED - %s has no active keys. Every request will be refused until one is added.",
                      self.path)
            return
        self._keys = keys
        self.mode = "on"
        log.info("keys: ON - %d active key(s) loaded from %s", len(keys), self.path)

    def check(self, authorization: Optional[str]) -> tuple[bool, Optional[str]]:
        """Return (allowed, key name). Name is None when open or refused."""
        self.refresh()
        if self.mode == "off":
            return True, None
        if self.mode == "closed" or not authorization:
            return False, None
        parts = authorization.split(None, 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            return False, None
        presented = parts[1].strip().encode()
        found: Optional[str] = None
        for key, name in self._keys:   # compare against every key: no early exit on a match
            if hmac.compare_digest(presented, key.encode()):
                found = name
        return (found is not None), found


class AuthMiddleware:
    """Pure ASGI, so it covers unknown routes too. The key name goes to scope['state'] for the usage log."""

    def __init__(self, app, store: KeyStore):
        self.app = app
        self.store = store

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["path"] in OPEN_PATHS:
            return await self.app(scope, receive, send)
        headers = {k.lower(): v for k, v in scope.get("headers", [])}
        auth = headers.get(b"authorization", b"").decode("latin-1") or None
        ok, name = self.store.check(auth)
        if not ok:
            await send({"type": "http.response.start", "status": 401,
                        "headers": [(b"content-type", b"application/json"),
                                    (b"content-length", str(len(UNAUTHORIZED_BODY)).encode()),
                                    (b"www-authenticate", b"Bearer")]})
            await send({"type": "http.response.body", "body": UNAUTHORIZED_BODY})
            return
        scope.setdefault("state", {})["key_name"] = name
        await self.app(scope, receive, send)
