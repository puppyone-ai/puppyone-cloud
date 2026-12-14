"""Provider adapters for generic hints. Inputs are opaque destinations, never Host payloads."""

from __future__ import annotations

import asyncio
import json
import re
import time
from pathlib import Path
from urllib.parse import urlencode

import httpx
import jwt
from cryptography.hazmat.primitives.serialization import load_pem_private_key

from .mobile_push import keyring, platforms

_GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
_FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging"


def _text(state: str) -> str:
    if state in ("needs_approval", "needs_answer"):
        return "An Agent needs your attention."
    if state == "finished":
        return "An Agent finished."
    if state == "failed":
        return "An Agent stopped."
    return "An Agent is working."


def _activity(state: str, started: int, now: int) -> dict:
    # Swift's default Codable Date is seconds since 2001-01-01. The system
    # must never synthesize a command, request ID or actionable approval button.
    terminal = state in ("finished", "failed")
    content = {"state": "done" if terminal else ("working" if state == "running" else "approval"),
               "title": "PuppyOne", "step": _text(state), "startedAt": started - 978307200}
    aps = {"timestamp": now, "event": "end" if terminal else "update", "content-state": content}
    if terminal:
        aps["dismissal-date"] = now + 60
    else:
        aps["stale-date"] = now + 300
    return {"aps": aps}


class PushDelivery:
    def __init__(self, settings, transport: httpx.AsyncBaseTransport | None = None):
        self.keys = keyring(settings)
        self.platforms = platforms(settings)
        if not self.platforms:
            raise ValueError("No mobile push provider configured")
        self.topic = settings.MOBILE_PUSH_APNS_TOPIC
        self.apple_team = settings.MOBILE_PUSH_APNS_TEAM_ID
        self.apple_key_id = settings.MOBILE_PUSH_APNS_KEY_ID
        if self.platforms - {"fcm"}:
            self.apple_key = load_pem_private_key(Path(settings.MOBILE_PUSH_APNS_KEY_FILE).read_bytes(), password=None)
        if "fcm" in self.platforms:
            account = json.loads(Path(settings.MOBILE_PUSH_FCM_CREDENTIALS_FILE).read_text())
            self.project = account["project_id"]
            if not re.fullmatch(r"[a-z][a-z0-9-]{4,29}", self.project):
                raise ValueError("Invalid Firebase project ID")
            self.email = account["client_email"]
            self.google_key = load_pem_private_key(account["private_key"].encode(), password=None)
        self.apple_auth = self.google_auth = ""
        self.apple_until = self.google_until = 0
        self.google_lock = asyncio.Lock()
        # Use the low-level transport: httpx.Client emits URLs (including APNs
        # tokens) at INFO. Do not follow redirects, inherit proxies or log errors.
        self.transport = transport or httpx.AsyncHTTPTransport(http2=True, trust_env=False)

    async def close(self) -> None:
        await self.transport.aclose()

    async def post(self, url: str, **kwargs) -> httpx.Response:
        req = httpx.Request("POST", url, extensions={"timeout": httpx.Timeout(5).as_dict()}, **kwargs)
        res = await self.transport.handle_async_request(req)
        try:
            await res.aread()
        finally:
            await res.aclose()
        return res

    async def google_bearer(self) -> str:
        async with self.google_lock:
            now = int(time.time())
            if now < self.google_until:
                return self.google_auth
            assertion = jwt.encode({"iss": self.email, "scope": _FCM_SCOPE, "aud": _GOOGLE_TOKEN,
                                    "iat": now, "exp": now + 3600}, self.google_key, algorithm="RS256")
            res = await self.post(_GOOGLE_TOKEN, headers={"content-type": "application/x-www-form-urlencoded"},
                                  content=urlencode({"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                                                     "assertion": assertion}))
            if res.status_code != 200:
                raise RuntimeError("Push authorization unavailable")
            data = res.json()
            self.google_auth = data["access_token"]
            self.google_until = now + min(3600, int(data["expires_in"])) - 120
            return self.google_auth

    async def deliver(self, dest: dict, job_id: str) -> str:
        if dest["platform"] not in self.platforms:
            return "discard"
        token = self.keys.decrypt(dest["sealed_token"].encode()).decode()
        state = dest["state"]
        now = int(time.time())
        if dest["platform"] == "fcm":
            bearer = await self.google_bearer()
            message = {"token": token, "data": {"kind": "agent-update"},
                       "notification": {"title": "PuppyOne", "body": _text(state)},
                       "android": {"ttl": "300s", "notification": {"tag": job_id}}}
            res = await self.post(f"https://fcm.googleapis.com/v1/projects/{self.project}/messages:send",
                                  headers={"authorization": f"Bearer {bearer}"}, json={"message": message})
            if res.status_code == 401:
                self.google_until = 0
            if res.status_code == 404 and any(item.get("errorCode") == "UNREGISTERED"
                                               for item in res.json().get("error", {}).get("details", [])):
                return "invalid"
        else:
            if now >= self.apple_until:
                self.apple_auth = jwt.encode({"iss": self.apple_team, "iat": now}, self.apple_key,
                                             algorithm="ES256", headers={"kid": self.apple_key_id})
                self.apple_until = now + 3000
            host = "api.sandbox.push.apple.com" if dest["platform"] == "apns-sandbox" else "api.push.apple.com"
            activity = dest["activity"]
            payload = _activity(state, dest["started_at"], now) if activity else {
                "aps": {"alert": {"title": "PuppyOne", "body": _text(state)}, "sound": "default"},
                "kind": "agent-update",
            }
            headers = {"authorization": f"bearer {self.apple_auth}", "apns-id": job_id,
                       "apns-push-type": "liveactivity" if activity else "alert",
                       "apns-priority": "5" if activity else "10", "apns-expiration": str(now + 300),
                       "apns-topic": self.topic + (".push-type.liveactivity" if activity else "")}
            if not activity:
                headers["apns-collapse-id"] = job_id
            res = await self.post(f"https://{host}/3/device/{token}", headers=headers, json=payload)
            if res.status_code == 410 or (res.status_code == 400 and res.json().get("reason") == "BadDeviceToken"):
                return "invalid"
            if res.status_code == 403:
                self.apple_until = 0
        if 200 <= res.status_code < 300:
            return "sent"
        if res.status_code in (401, 403, 408, 429) or res.status_code >= 500:
            return "retry"
        return "discard"
