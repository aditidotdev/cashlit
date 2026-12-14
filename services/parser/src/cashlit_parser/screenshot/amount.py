"""The amount, found by its rupee sign and then read without it.

Tesseract's English model doesn't know ₹ and may read it as a digit (₹250 as
2250) or spoil the digits next to it. So the sign is recognised by its shape,
cut off, and the number alone is read three times at different sizes. At least
two readings must give the same amount, and none may give another one.
"""

from __future__ import annotations

import re

from PIL import Image, ImageOps

from .config import ScreenshotConfig
from .ocr import Line, crop, read_again

# Indian grouping: 250 · 1,250 · 12,34,567.50. A lost comma or digit doesn't fit.
NUMBER = re.compile(r"(?:[1-9][0-9]?(?:,[0-9]{2})*,[0-9]{3}|[0-9]{1,3})(?:\.[0-9]{2})?")
DIGITS = "0123456789,."
READINGS = ((32, DIGITS), (36, None), (40, DIGITS))  # height in pixels, characters allowed
# A line this much smaller than the tallest one above the status is not the amount.
NEARLY_TALLEST = 0.8

Run = tuple[int, int]


def _ink(im: Image.Image) -> Image.Image:
    """255 where there is ink, 0 elsewhere."""
    return ImageOps.autocontrast(im).point(lambda v: 255 if v < 128 else 0)


def _runs(values: list[float], at_least: float) -> list[Run]:
    """Stretches of `values` that reach `at_least`."""
    runs: list[Run] = []
    start = None
    for i, v in enumerate([*values, -1.0]):
        if v >= at_least and start is None:
            start = i
        elif v < at_least and start is not None:
            runs.append((start, i))
            start = None
    return runs


def _columns(ink: Image.Image) -> list[float]:
    """Share of ink per column."""
    strip = ink.convert("F").resize((ink.width, 1), Image.Resampling.BOX)
    return [v / 255 for v in strip.get_flattened_data()]


def _rows(ink: Image.Image) -> list[float]:
    strip = ink.convert("F").resize((1, ink.height), Image.Resampling.BOX)
    return [v / 255 for v in strip.get_flattened_data()]


def is_rupee_sign(glyph: Image.Image) -> bool:
    """₹ has two separate bars across its whole width in the upper half. No digit has."""
    used = _runs(_rows(glyph), 0.01)
    if not used:
        return False
    glyph = glyph.crop((0, used[0][0], glyph.width, used[-1][1]))
    bars = _runs(_rows(glyph), 0.8)
    return len(bars) == 2 and bars[0][0] < 0.1 * glyph.height and bars[1][1] < 0.5 * glyph.height


def without_sign(im: Image.Image) -> Image.Image | None:
    """The part of the line after the rupee sign, or None if it doesn't start with one."""
    ink = _ink(im)
    glyphs = _runs(_columns(ink), 0.005)
    if len(glyphs) < 2:
        return None
    (left, right), (following, _) = glyphs[0], glyphs[1]
    if not is_rupee_sign(ink.crop((left, 0, right, ink.height))):
        return None
    return im.crop(((right + following) // 2, 0, im.width, im.height))


def to_paise(text: str) -> int | None:
    """ "1,250.50" -> 125050, without floats. None if it isn't one clean number."""
    if not NUMBER.fullmatch(text):
        return None
    rupees, _, paise = text.replace(",", "").partition(".")
    return int(rupees) * 100 + int(paise or 0)


def number_of(im: Image.Image, line: Line) -> Image.Image | None:
    """The picture of a line's number without its sign, or None if it has no sign."""
    # OCR may box only part of "₹1", so look further left and right.
    left, top, right, bottom = line.box
    return without_sign(crop(im, (left - line.height, top, right + line.height, bottom), 12))


def find_amount(im: Image.Image, lines: list[Line]) -> tuple[int, Image.Image] | None:
    """(index of the amount's line, its picture without the sign).

    The amount is the largest text in these lines. A smaller "₹100" is in a note.
    """
    tallest = max((line.height for line in lines), default=0)
    for i in sorted(range(len(lines)), key=lambda i: -lines[i].height):
        if lines[i].height < NEARLY_TALLEST * tallest:
            break
        number = number_of(im, lines[i])
        if number is not None:
            return i, number
    return None


def read_amount(number: Image.Image, config: ScreenshotConfig) -> int | None:
    """Paise, or None when the readings don't agree."""
    readings = [
        to_paise(read_again(number, config, height=height, allowed=allowed).replace(" ", ""))
        for height, allowed in READINGS
    ]
    # A reading that isn't a number says nothing; one with another number is a contradiction.
    amounts = [r for r in readings if r]
    return amounts[0] if len(amounts) >= 2 and len(set(amounts)) == 1 else None


def read_total(im: Image.Image, line: Line, config: ScreenshotConfig) -> int | None:
    """The amount at the end of a line such as "Total amount ₹1,005.90"."""
    words = [w for w in line.words if re.search(r"[0-9]", w.text)]
    number = number_of(im, Line(tuple(words[-1:]))) if words else None
    return None if number is None else read_amount(number, config)
