"""Structured JSON logging with redaction applied to every record."""

from __future__ import annotations

import json
import logging
import sys
from datetime import UTC, datetime
from typing import Any

from .redaction import get_redactor

# Attributes every LogRecord has; anything else came from `extra=`.
_STANDARD_ATTRS = set(vars(logging.makeLogRecord({}))) | {"message", "asctime"}


class RedactingJsonFormatter(logging.Formatter):
    def __init__(self, service: str) -> None:
        super().__init__()
        self.service = service

    def format(self, record: logging.LogRecord) -> str:
        redactor = get_redactor()
        extra: dict[str, Any] = {k: v for k, v in vars(record).items() if k not in _STANDARD_ATTRS}
        entry: dict[str, Any] = {
            "level": record.levelname.lower(),
            "time": datetime.fromtimestamp(record.created, UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
            "service": self.service,
            **redactor.redact_value(extra),
            "msg": redactor.redact_string(record.getMessage()),
        }
        if record.exc_info:
            entry["err"] = redactor.redact_string(self.formatException(record.exc_info))
        return json.dumps(entry, ensure_ascii=False, default=str)


def get_logger(service: str, level: str = "INFO") -> logging.Logger:
    logger = logging.getLogger(f"cashlit.{service}")
    if not logger.handlers:
        handler = logging.StreamHandler(sys.stdout)
        handler.setFormatter(RedactingJsonFormatter(service))
        logger.addHandler(handler)
        logger.propagate = False
    logger.setLevel(level.upper())
    return logger
