"""Hides everything personal in a statement cell while keeping its shape.

Letters become x/X and digits become 9. Only words from KEEP_WORDS (column
titles and bank jargon) stay readable, because the parser is written from them.
"""

from __future__ import annotations

import re

# Never add a word here that could be part of a person's, shop's or place's name.
KEEP_WORDS = frozenset(
    """
    txn transaction transactions date value description narration particulars details remarks
    ref reference no number cheque chq debit credit withdrawal withdrawals deposit deposits
    amount balance opening closing account statement from to start end period currency inr rs
    name address branch code ifsc micr cif customer type product interest rate limit
    available drawing power nomination registered email phone mobile page of brought carried
    forward total summary generated computer signature
    transfer by upi dr cr neft imps rtgs atm wdl cash pos ecom nach ach ecs inb charges
    """.split()
)

_WORD = re.compile(r"[A-Za-z]+")


def _mask_word(match: re.Match[str]) -> str:
    word = match.group()
    if word.lower() in KEEP_WORDS:
        return word
    return "".join("X" if ch.isupper() else "x" for ch in word)


def _mask_other(ch: str) -> str:
    if ch.isnumeric():
        return "9"
    if ch.isascii() or ch == "₹" or ch.isspace():
        return ch
    return "x"  # other scripts, accents and combining marks


def mask(text: str) -> str:
    """ "Txn Date 13 Dec, ROHIT 1,250.00" -> "Txn Date 99 Xxx, XXXXX 9,999.99"."""
    # Non-ASCII first, so "é" inside a word can't split it into a kept word and a rest.
    ascii_only = "".join(_mask_other(ch) for ch in text)
    return _WORD.sub(_mask_word, ascii_only)
