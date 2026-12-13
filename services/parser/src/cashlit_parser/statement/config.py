"""config/statement.yaml, loaded once with its patterns compiled."""

from __future__ import annotations

import re
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

import yaml

from ..paths import config_path

KINDS = frozenset({"cash_withdrawal", "bank_charge"})


@dataclass(frozen=True)
class Rule:
    regex: re.Pattern[str]
    method: str
    kind: str | None
    join: bool
    recognised: bool


@dataclass(frozen=True)
class DetailsRules:
    max_payee_chars: int
    max_note_chars: int
    ignore_remarks: frozenset[str]
    tail: re.Pattern[str]
    rules: tuple[Rule, ...]
    default_method: str


def _rule(raw: dict[str, Any]) -> Rule:
    kind = raw.get("kind")
    if kind is not None and kind not in KINDS:
        raise ValueError(f"statement.yaml: unknown kind {kind!r}")
    return Rule(
        regex=re.compile(raw["regex"], re.DOTALL),
        method=raw["method"],
        kind=kind,
        join=raw.get("join", False),
        recognised=raw.get("recognised", True),
    )


@dataclass(frozen=True)
class StatementConfig:
    columns: dict[str, str]
    labels: dict[str, str]
    summary_title: str
    summary_columns: dict[str, str]
    details: DetailsRules


def _lower(values: dict[str, str]) -> dict[str, str]:
    return {k: v.lower() for k, v in values.items()}


@lru_cache(maxsize=1)
def get_config() -> StatementConfig:
    raw = yaml.safe_load(config_path("statement.yaml").read_text(encoding="utf-8"))
    d = raw["details"]
    return StatementConfig(
        columns=_lower(raw["columns"]),
        labels=_lower(raw["labels"]),
        summary_title=raw["summary"]["title"].lower(),
        summary_columns=_lower(raw["summary"]["columns"]),
        details=DetailsRules(
            max_payee_chars=d["max_payee_chars"],
            max_note_chars=d["max_note_chars"],
            ignore_remarks=frozenset(d["ignore_remarks"]),
            tail=re.compile(d["tail"], re.DOTALL),
            rules=tuple(_rule(r) for r in d["rules"]),
            default_method=d["default_method"],
        ),
    )
