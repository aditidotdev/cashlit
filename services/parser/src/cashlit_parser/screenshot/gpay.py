"""Turns a Google Pay payment screen into fields.

Nothing is guessed: when the amount, direction, date or UPI transaction ID is
missing or unclear, the screenshot is refused with a code and goes to the
review queue. Names and notes are other people's text: they are cleaned and
passed on as plain data, never interpreted.

Not returned, because nothing needs them: UPI IDs, bank account digits and the
owner's own name.
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

from PIL import Image

from .amount import find_amount, number_of, read_amount, read_total
from .config import ScreenshotConfig, get_config
from .ocr import ImageError, Line, crop, load_image, read_again, read_lines

IST = ZoneInfo("Asia/Kolkata")
REFERENCE_HEIGHTS = (32, 40, 48)  # sizes for the extra readings of the transaction ID
MONTHS = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")


@dataclass(frozen=True)
class Fields:
    amount_paise: int | None = None
    direction: str | None = None
    occurred_at: datetime | None = None  # UTC
    ref_no: str | None = None
    payee: str | None = None
    note: str | None = None

    def to_json(self) -> dict[str, Any]:
        raw = asdict(self)
        at = self.occurred_at
        return {
            "amountPaise": raw["amount_paise"],
            "direction": raw["direction"],
            "occurredAt": at.strftime("%Y-%m-%dT%H:%M:%SZ") if at else None,
            "refNo": raw["ref_no"],
            "payee": raw["payee"],
            "note": raw["note"],
        }


class ScreenshotError(Exception):
    """Refused. `fields` holds what could be read, so the owner can recognise it."""

    def __init__(self, code: str, fields: Fields | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.fields = fields or Fields()


def clean(text: str, limit: int) -> str | None:
    """Printable text on one line, at most `limit` characters."""
    kept = "".join(" " if unicodedata.category(ch)[0] in "CZ" else ch for ch in text)
    return " ".join(kept.split())[:limit].strip() or None


def parse_when(text: str, config: ScreenshotConfig) -> datetime | None:
    """The time shown on the screen is Indian time; the result is UTC."""
    for pattern in config.dates:
        m = pattern.search(text)
        if not m:
            continue
        month = m["month"][:3].lower()
        hour, minute = int(m["hour"]), int(m["minute"])
        if month not in MONTHS or not 1 <= hour <= 12:
            return None
        hour = hour % 12 + (12 if m["half"].lower() == "p" else 0)
        try:
            local = datetime(
                int(m["year"]), MONTHS.index(month) + 1, int(m["day"]), hour, minute, tzinfo=IST
            )
        except ValueError:
            return None
        return local.astimezone(UTC)
    return None


def _first(lines: list[Line], test: Any) -> int | None:
    return next((i for i, line in enumerate(lines) if test(line)), None)


def above_status(lines: list[Line], config: ScreenshotConfig) -> list[Line]:
    """The top of the screen: heading, amount and note."""
    end = _first(
        lines,
        lambda x: (
            config.done.match(x.text)
            or config.failed.match(x.text)
            or any(d.search(x.text) for d in config.dates)
        ),
    )
    return lines[:end]


def locate_amount(
    im: Image.Image, above: list[Line], config: ScreenshotConfig
) -> tuple[int, Image.Image] | None:
    """Like find_amount, but skips the profile circle: its letter can be the largest text."""
    heading = _first(above, lambda x: config.debit.match(x.text) or config.credit.match(x.text))
    start = 0 if heading is None else heading + 1
    # An amount before it means this "heading" is a note such as "to mum".
    if any(number_of(im, line) is not None for line in above[:start]):
        start = 0
    found = find_amount(im, above[start:])
    return None if found is None else (start + found[0], found[1])


def _read_reference(
    im: Image.Image, lines: list[Line], config: ScreenshotConfig
) -> tuple[str | None, bool]:
    """(UPI transaction ID, whether something was there but unclear)."""
    exact = re.compile(rf"[0-9]{{{config.reference_digits}}}")
    unclear = False
    for i, line in enumerate(lines):
        label = config.reference.match(line.text)
        if not label:
            continue
        # The number is after the label, or on the next line.
        rest = label["rest"].replace(" ", "")
        if rest:
            first = rest
            words = [w for w in line.words if re.search(r"[0-9]", w.text)]
            where = Line(tuple(words)) if words else line
        elif i + 1 < len(lines):
            where = lines[i + 1]
            first = where.text.replace(" ", "")
        else:
            continue
        number = crop(im, where.box, 10)
        readings = Counter(
            [first]
            + [
                read_again(number, config, height=h, allowed="0123456789").replace(" ", "")
                for h in REFERENCE_HEIGHTS
            ]
        )
        # One wrong digit would make it another payment, so nearly all readings must agree.
        best, votes = readings.most_common(1)[0]
        if exact.fullmatch(best) and votes >= len(REFERENCE_HEIGHTS):
            return best, False
        unclear = True
    return None, unclear


def parse_lines(im: Image.Image, lines: list[Line], config: ScreenshotConfig) -> Fields:
    if not lines:
        raise ScreenshotError("unreadable")
    problems: list[str] = []
    fields = Fields()

    when = _first(lines, lambda x: any(d.search(x.text) for d in config.dates))
    above = above_status(lines, config)

    amount = locate_amount(im, above, config)
    if amount is None:
        problems.append("no_amount")
    else:
        paise = read_amount(amount[1], config)
        totals = [read_total(im, x, config) for x in lines if config.total.match(x.text)]
        # A total that differs means a fee was left out, or one of the two was misread.
        if any(total != paise for total in totals):
            paise = None
        if paise is None:
            problems.append("unclear")
        fields = replace(fields, amount_paise=paise)

    ref_no, unclear = _read_reference(im, lines, config)
    if ref_no is None:
        problems.append("unclear" if unclear else "no_reference")
    fields = replace(fields, ref_no=ref_no)

    # Only the heading above the amount says the direction: a note can be "to mum".
    heading = above[: amount[0]] if amount else above
    sides: dict[str, tuple[Line, re.Match[str]]] = {}
    for line in heading:
        for side, pattern in (("debit", config.debit), ("credit", config.credit)):
            if match := pattern.match(line.text):
                sides[side] = (line, match)
    if len(sides) == 1:
        [(side, (line, match))] = sides.items()
        sure = line.confidence >= config.min_confidence
        fields = replace(
            fields,
            direction=side,
            payee=clean(match["name"], config.max_payee_chars) if sure else None,
        )
    else:
        problems.append("unclear" if sides else "no_direction")

    if when is None:
        problems.append("no_date")
    else:
        at = parse_when(lines[when].text, config)
        again = parse_when(read_again(crop(im, lines[when].box, 10), config), config)
        if at is None or at != again:
            problems.append("unclear")
        else:
            fields = replace(fields, occurred_at=at)

    if amount and len(above) < len(lines):
        note = [
            line.text
            for line in above[amount[0] + 1 :]
            if line.confidence >= config.min_confidence and not config.not_a_note.search(line.text)
        ]
        fields = replace(fields, note=clean(" ".join(note), config.max_note_chars))

    failed = any(config.failed.match(line.text) for line in lines)
    done = any(config.done.match(line.text) for line in lines)
    if failed:
        raise ScreenshotError("not_completed", fields)
    if len(problems) >= 4:
        raise ScreenshotError("unreadable", fields)  # probably not a payment screen at all
    if not done:
        raise ScreenshotError("not_completed", fields)
    if problems:
        # A missing field says more than an unclear one.
        missing = [p for p in problems if p != "unclear"]
        raise ScreenshotError((missing or problems)[0], fields)
    return fields


def parse_screenshot(data: bytes, config: ScreenshotConfig | None = None) -> Fields:
    config = config or get_config()
    try:
        im = load_image(data, config)
        return parse_lines(im, read_lines(im, config), config)
    except ImageError as err:
        raise ScreenshotError(err.code) from err
