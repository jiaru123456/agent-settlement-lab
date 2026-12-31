"""Single-process session lifecycle and bounded telemetry. No raw payloads in logs."""
from collections import deque
from dataclasses import dataclass, field
from hashlib import sha256
from hmac import compare_digest
import math
import os
from pathlib import Path
import secrets
from threading import BoundedSemaphore, Lock
from time import monotonic

from fastapi import HTTPException

ROOT = Path(__file__).resolve().parent
ROLES = ("preparer", "reviewer")


@dataclass(frozen=True)
class Settings:
    path: Path
    passwords: dict[str, str] = field(default_factory=dict, repr=False)

    def __post_init__(self):
        if self.passwords and (set(self.passwords) != set(ROLES)
                or any(len(p.strip()) < 12 or len(p) > 256 for p in self.passwords.values())
                or len(set(self.passwords.values())) != 2):
            raise ValueError("须分别设置两个不同的口令，每个至少 12 个字符")

    @property
    def demo(self):
        return not self.passwords

    @classmethod
    def load(cls):
        passwords = {role: os.getenv("RL_" + role.upper() + "_PASSWORD", "") for role in ROLES}
        auth = os.getenv("RL_AUTH", "")
        if auth not in ("", "required"):
            raise ValueError("RL_AUTH 仅允许留空或 required")
        protected = any(passwords.values()) or auth == "required"
        filename = "ledger.sqlite3" if protected else "demo.sqlite3"
        return cls(Path(os.getenv("RL_DB", ROOT / "data" / filename)),
                   passwords if protected else {})


class Runtime:
    """Server creates the identity. An agent has no session or access to this object."""
    def __init__(self, settings):
        self.settings = settings
        self.sessions = {}
        self.lock = Lock()
        self.failed_logins = deque()
        self.window = deque(maxlen=250)
        self.agent_slots = BoundedSemaphore(3)
        self.requests = self.errors = self.agent_runs = 0
        self.recent_alerts = deque(maxlen=8)

    def login(self, username, password):
        now = monotonic()
        with self.lock:
            while self.failed_logins and self.failed_logins[0] < now - 60:
                self.failed_logins.popleft()
            if len(self.failed_logins) >= 12:
                raise HTTPException(429, "登录失败次数过多，一分钟后重试")
            expected = self.settings.passwords.get(username, "")
            if username not in ROLES or not compare_digest(password.encode(), expected.encode()):
                self.failed_logins.append(now)
                raise HTTPException(401, "账号或口令不正确")
            self.sessions = {k: v for k, v in self.sessions.items() if v[1] > now}
            if len(self.sessions) >= 128:
                raise HTTPException(429, "会话已满，请先退出其他会话")
            token = secrets.token_urlsafe(32)
            self.sessions[sha256(token.encode()).digest()] = (username, now + 3600)
            return {"role": username, "token": token}

    def identify(self, request, *, logout=False):
        header = request.headers.get("Authorization", "")
        key = sha256(header.removeprefix("Bearer ").encode()).digest()
        with self.lock:
            session = self.sessions.get(key)
            if not header.startswith("Bearer ") or not session or session[1] <= monotonic():
                raise HTTPException(401, "会话已失效，请重新登录")
            if logout:
                del self.sessions[key]
            return session[0]

    def observe(self, ms, status, rid):
        with self.lock:
            self.requests += 1
            self.errors += int(status >= 500)
            self.window.append(ms)
            if status >= 500 or ms > 1500:
                self.recent_alerts.append(f"{'请求异常' if status >= 500 else '慢请求'} · {rid} · {ms:.0f} ms")

    def agent_result(self, mode, rid):
        with self.lock:
            self.agent_runs += 1
            if mode == "fallback":
                self.recent_alerts.append(f"网关降级 · {rid} · 已转规则核查")

    def metrics(self):
        with self.lock:
            n = len(self.window)
            p95 = sorted(self.window)[math.ceil(n * .95)-1] if n else 0
            return dict(requests=self.requests, errors=self.errors, p95_ms=round(p95, 2),
                        agent_runs=self.agent_runs, alerts=list(reversed(self.recent_alerts)))
