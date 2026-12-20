import math
import threading
import time
from dataclasses import dataclass, field

from fastapi import Request


def extract_client_ip(request: Request, trust_proxy_headers: bool) -> str:
    if trust_proxy_headers:
        first = request.headers.get("x-forwarded-for", "").partition(",")[0].strip()
        if first:
            return first
    return request.client.host if request.client else "unknown"


@dataclass
class _Bucket:
    failures: list[float] = field(default_factory=list)
    locked_until: float = 0
    expires_at: float = 0


class LoginRateLimiter:
    """Single-worker sliding windows for IP and (IP, normalized username)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: dict[str | tuple[str, str], _Bucket] = {}
        self._next_cleanup = 0.0

    def _retry_after(self, ip: str, account: tuple[str, str], now: float) -> int | None:
        if now >= self._next_cleanup:
            self._buckets = {
                key: bucket
                for key, bucket in self._buckets.items()
                if bucket.expires_at > now
            }
            self._next_cleanup = now + 60
        deadline = max(
            (self._buckets[key].locked_until for key in (ip, account) if key in self._buckets),
            default=0,
        )
        return math.ceil(deadline - now) if deadline > now else None

    def check(self, ip: str, username: str) -> int | None:
        with self._lock:
            return self._retry_after(ip, (ip, username.strip().lower()), time.monotonic())

    def record_failure(
        self,
        ip: str,
        username: str,
        *,
        max_attempts: int,
        window_seconds: int,
        lockout_seconds: int,
    ) -> int | None:
        account = (ip, username.strip().lower())
        with self._lock:
            now = time.monotonic()
            # A concurrent attempt may have locked this IP during password verification.
            retry_after = self._retry_after(ip, account, now)
            if retry_after is not None:
                return retry_after

            for key in (ip, account):
                bucket = self._buckets.setdefault(key, _Bucket())
                bucket.failures = [t for t in bucket.failures if t > now - window_seconds]
                bucket.failures.append(now)
                bucket.expires_at = now + window_seconds
                if len(bucket.failures) >= max_attempts:
                    bucket.failures.clear()
                    bucket.locked_until = bucket.expires_at = now + lockout_seconds
                    retry_after = lockout_seconds
            return retry_after

    def record_success(self, ip: str, username: str) -> None:
        with self._lock:
            # Preserve IP-wide failures to prevent rotating accounts around the limit.
            self._buckets.pop((ip, username.strip().lower()), None)

    def reset(self) -> None:
        with self._lock:
            self._buckets.clear()
            self._next_cleanup = 0.0


login_rate_limiter = LoginRateLimiter()
