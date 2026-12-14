"""config/screenshot.yaml, loaded once with its patterns compiled."""

from __future__ import annotations

import re
from dataclasses import dataclass
from functools import lru_cache

import yaml

from ..paths import config_path

# What OCR makes of an icon in front of a line: "@ Completed", "(v) Completed".
_JUNK = r"(?:\W{0,3}|\W?\w\W?\s)"


@dataclass(frozen=True)
class ScreenshotConfig:
    max_bytes: int
    max_pixels: int
    work_width: int
    timeout_seconds: float
    min_confidence: float
    debit: re.Pattern[str]
    credit: re.Pattern[str]
    done: re.Pattern[str]
    failed: re.Pattern[str]
    total: re.Pattern[str]
    reference: re.Pattern[str]
    reference_digits: int
    dates: tuple[re.Pattern[str], ...]
    not_a_note: re.Pattern[str]
    max_payee_chars: int
    max_note_chars: int


def _compile(pattern: str) -> re.Pattern[str]:
    return re.compile(pattern.replace("{junk}", _JUNK), re.IGNORECASE)


@lru_cache(maxsize=1)
def get_config() -> ScreenshotConfig:
    raw = yaml.safe_load(config_path("screenshot.yaml").read_text(encoding="utf-8"))
    return ScreenshotConfig(
        **raw["image"],
        **raw["ocr"],
        debit=_compile(raw["direction"]["debit"]),
        credit=_compile(raw["direction"]["credit"]),
        done=_compile(raw["status"]["done"]),
        failed=_compile(raw["status"]["failed"]),
        total=_compile(raw["total"]),
        reference=_compile(raw["reference"]["label"]),
        reference_digits=raw["reference"]["digits"],
        dates=tuple(_compile(d) for d in raw["dates"]),
        not_a_note=_compile(raw["not_a_note"]),
        **raw["limits"],
    )
