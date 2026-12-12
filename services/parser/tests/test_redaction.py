"""Runs the shared redaction cases (also run by vitest) plus Python-specific checks."""

import copy
import io
import json
import logging

import pytest
import yaml

from cashlit_parser.log import RedactingJsonFormatter
from cashlit_parser.paths import config_path
from cashlit_parser.redaction import get_redactor, redact

CASES = yaml.safe_load(config_path("redaction.cases.yaml").read_text(encoding="utf-8"))
R = get_redactor()


@pytest.mark.parametrize("case", CASES["strings"], ids=lambda c: c["name"])
def test_shared_string_cases(case):
    assert R.redact_string(case["input"]) == case["expected"]


@pytest.mark.parametrize("case", CASES["keys"], ids=lambda c: c["key"])
def test_shared_key_cases(case):
    assert R.is_sensitive_key(case["key"]) is case["sensitive"]


@pytest.mark.parametrize("case", CASES["objects"], ids=lambda c: c["name"])
def test_shared_object_cases(case):
    assert redact(case["input"]) == case["expected"]


def test_does_not_mutate_input():
    data = {"sms": "A/C X1234", "nested": {"detail": "a.b@okaxis"}}
    before = copy.deepcopy(data)
    redact(data)
    assert data == before


def test_circular_reference():
    a: dict = {"event": "x"}
    a["self"] = a
    assert redact(a) == {"event": "x", "self": "[Circular]"}


def test_logger_redacts_message_and_extra():
    stream = io.StringIO()
    logger = logging.getLogger("cashlit.test-redaction")
    handler = logging.StreamHandler(stream)
    handler.setFormatter(RedactingJsonFormatter("test"))
    logger.addHandler(handler)
    logger.propagate = False
    logger.setLevel(logging.INFO)

    logger.info(
        "paid %s", "ramesh.k@okaxis", extra={"payee": "RAMESH KUMAR", "amount_paise": 25000}
    )

    line = json.loads(stream.getvalue())
    raw = stream.getvalue()
    assert "okaxis" not in raw and "RAMESH" not in raw
    assert line["msg"] == "paid [REDACTED:upi_id]"
    assert line["payee"] == "[REDACTED:key]"
    assert line["amount_paise"] == 25000
    assert line["time"].endswith("Z")
