"""Deterministic test installations shared by unit and PostgreSQL tests."""

import hashlib
import time

from cryptography.hazmat.primitives.asymmetric import ed25519

OWNER = "11111111-1111-1111-1111-111111111111"
LOGIN = "22222222-2222-4222-8222-222222222222"
PATH = "/api/v1/hosts/mobile-push"
TOKEN = "ab" * 32


def signed(owner=OWNER, revision=None, approvals=True, platform="apns", token=TOKEN, seed=7):
    key = ed25519.Ed25519PrivateKey.from_private_bytes(bytes([seed]) * 32)
    revision = revision or time.time_ns() // 1000
    digest = hashlib.sha256(token.encode()).hexdigest()
    message = f"puppyone-mobile-push-v1\n{owner}\n{platform}\n{digest}\n{revision}\n{int(approvals)}\n0\n\n\n"
    return {"platform": platform, "token": token, "approvals": approvals, "finished": False,
            "installation": key.public_key().public_bytes_raw().hex(), "revision": revision,
            "signature": key.sign(message.encode()).hex()}
