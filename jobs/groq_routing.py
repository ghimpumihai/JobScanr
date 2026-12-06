"""Same-account routing for rate limits explicitly identified as model-specific."""

import math
import os
import re
import time
from collections.abc import Callable

import httpx

DEFAULT_MODEL = "openai/gpt-oss-120b"
DEFAULT_FALLBACK = "openai/gpt-oss-20b"


def drafting_models(primary: str) -> tuple[str, ...]:
    fallback = os.environ.get("GROQ_FALLBACK_MODEL", DEFAULT_FALLBACK).strip()
    return (primary, fallback) if fallback and fallback.lower() != "off" and fallback != primary else (primary,)


def retry_seconds(resp: httpx.Response) -> float:
    try:
        seconds = float(resp.headers["retry-after"])
        if math.isfinite(seconds) and seconds >= 0:
            return max(seconds, 1)
    except (KeyError, ValueError):
        pass
    return 60


def is_model_limit(resp: httpx.Response, model: str) -> bool:
    try:
        error = resp.json()["error"]
        message, code = error.get("message", ""), error.get("code") or ""
    except (ValueError, KeyError, TypeError, AttributeError):
        return False
    if not isinstance(message, str) or not isinstance(code, str):
        return False
    if re.search(r"organization[_ -]wide|all models|org(?:anization)?_rate_limit", f"{message} {code}", re.I):
        return False
    # Groq identifies the model as 'rate limit reached for model <id> in organization ...'.
    return bool(re.search(r"\bfor model\s+[\x60'\"]?" + re.escape(model) + r"(?![\w./-])", message, re.I))


class GroqCooldowns:
    """The provider remains authoritative across processes; this avoids repeat calls in one process."""

    def __init__(self, now: Callable[[], float] = time.monotonic) -> None:
        self.now = now
        self.until: dict[str, float] = {}
        self.shared_until = 0.0

    def available(self, model: str) -> bool:
        return self.now() >= max(self.shared_until, self.until.get(model, 0))

    def throttle(self, resp: httpx.Response, model: str) -> bool:
        until = self.now() + retry_seconds(resp)
        if is_model_limit(resp, model):
            self.until[model] = max(until, self.until.get(model, 0))
            return True
        self.shared_until = max(until, self.shared_until)
        return False
