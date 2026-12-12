"""Log redaction driven by config/redaction.yaml.

Python twin of packages/shared/src/redact.ts; both must pass
config/redaction.cases.yaml.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

import yaml

from .paths import config_path

MAX_DEPTH = 8


@dataclass(frozen=True)
class Redactor:
    exact_keys: frozenset[str]
    contains_keys: tuple[str, ...]
    patterns: tuple[tuple[re.Pattern[str], str], ...]
    key_replacement: str

    def is_sensitive_key(self, key: str) -> bool:
        k = key.lower()
        return k in self.exact_keys or any(part in k for part in self.contains_keys)

    def redact_string(self, value: str) -> str:
        for regex, replacement in self.patterns:
            value = regex.sub(lambda _m, r=replacement: r, value)
        return value

    def redact_value(self, value: Any) -> Any:
        """Return a redacted deep copy. Never mutates the input."""
        return self._walk(value, 0, set())

    def _walk(self, value: Any, depth: int, seen: set[int]) -> Any:
        if isinstance(value, str):
            return self.redact_string(value)
        if value is None or isinstance(value, bool | int | float):
            return value
        if depth >= MAX_DEPTH:
            return "[REDACTED:too_deep]"
        if id(value) in seen:
            return "[Circular]"
        seen = seen | {id(value)}
        if isinstance(value, BaseException):
            return {"type": type(value).__name__, "message": self.redact_string(str(value))}
        if isinstance(value, dict):
            return {
                k: self.key_replacement
                if isinstance(k, str) and self.is_sensitive_key(k)
                else self._walk(v, depth + 1, seen)
                for k, v in value.items()
            }
        if isinstance(value, list | tuple):
            return [self._walk(v, depth + 1, seen) for v in value]
        return self.redact_string(str(value))


def load_rules(path: Path | None = None) -> dict[str, Any]:
    with open(path or config_path("redaction.yaml"), encoding="utf-8") as f:
        return yaml.safe_load(f)


def create_redactor(rules: dict[str, Any]) -> Redactor:
    template: str = rules["replacement"]
    if "{name}" not in template:
        raise ValueError("replacement must contain {name}")
    keys = rules["sensitive_keys"]
    patterns = []
    for p in rules["patterns"]:
        flags = re.IGNORECASE if p.get("flags") == "i" else 0
        patterns.append((re.compile(p["regex"], flags), template.replace("{name}", p["name"])))
    return Redactor(
        exact_keys=frozenset(k.lower() for k in keys["exact"]),
        contains_keys=tuple(k.lower() for k in keys["contains"]),
        patterns=tuple(patterns),
        key_replacement=template.replace("{name}", "key"),
    )


@lru_cache(maxsize=1)
def get_redactor() -> Redactor:
    """The redactor built from config/redaction.yaml (loaded once)."""
    return create_redactor(load_rules())


def redact(value: Any) -> Any:
    return get_redactor().redact_value(value)
