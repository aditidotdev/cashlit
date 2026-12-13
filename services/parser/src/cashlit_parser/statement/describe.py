"""Turns the bank's Details text into fields. The raw text goes no further than here."""

from __future__ import annotations

import re
from dataclasses import dataclass

from .config import DetailsRules, get_config

_WRAP = re.compile(r"\r?\n ?")
_LONG_NUMBER = re.compile(r"[0-9]{6,}")


@dataclass(frozen=True)
class Details:
    method: str
    ref_no: str | None = None
    payee: str | None = None
    upi_id: str | None = None
    note: str | None = None
    # "cash_withdrawal" or "bank_charge" when the line isn't normal spending.
    kind: str | None = None
    # False when no rule fits: the line still counts, and its cleaned text is the note.
    recognised: bool = True


def _tidy(text: str, limit: int) -> str | None:
    return " ".join(text.split())[:limit].strip() or None


def describe(text: str, rules: DetailsRules | None = None) -> Details:
    rules = rules or get_config().details

    def note(value: str) -> str | None:
        return _tidy(_LONG_NUMBER.sub("#", value), rules.max_note_chars)

    # Cells wrap in the middle of words ("r\n ohit"): some texts must be joined without a space.
    joined = rules.tail.sub("", _WRAP.sub("", text))
    spaced = rules.tail.sub("", _WRAP.sub(" ", text))

    for rule in rules.rules:
        source = joined if rule.join else spaced
        m = rule.regex.search(source)
        if not m:
            continue
        found = m.groupdict()
        # A rule that splits the text decides what the note is; otherwise keep all of it.
        remark = note(found["remark"] or "") if "remark" in found else note(source)
        if remark and remark.lower() in rules.ignore_remarks:
            remark = None
        return Details(
            method=rule.method,
            ref_no=found.get("ref"),
            payee=_tidy(found.get("payee") or "", rules.max_payee_chars),
            upi_id=(found.get("upi_id") or "").strip() or None,
            note=remark,
            kind=rule.kind,
            recognised=rule.recognised,
        )
    return Details(method=rules.default_method, note=note(spaced), recognised=False)
