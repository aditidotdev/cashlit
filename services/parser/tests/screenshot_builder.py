"""Draws made-up Google Pay screens. Every name and number here is invented."""

from __future__ import annotations

import io
from dataclasses import dataclass, replace

from PIL import Image, ImageDraw, ImageFont

FONTS = {
    "noto": ("/usr/share/fonts/truetype/noto/NotoSans-{}.ttf", "Regular", "Bold"),
    "dejavu": ("/usr/share/fonts/truetype/dejavu/DejaVuSans{}.ttf", "", "-Bold"),
}


@dataclass(frozen=True)
class Screen:
    header: str = "To ROHIT KUMAR"
    amount: str = "₹250"
    note: str | None = "chai"
    status: str = "Completed"
    when: str = "14 Dec 2026, 2:05 pm"
    ref_label: str = "UPI transaction ID"
    ref: str | None = "634812345678"
    dark: bool = False
    font: str = "noto"
    width: int = 1080
    circle: str | None = None  # the letter in the profile circle
    phone: str | None = None  # under the heading
    total: str | None = None  # a bill: "Total amount", with a fee above it

    def but(self, **changes: object) -> Screen:
        return replace(self, **changes)  # type: ignore[arg-type]


def draw(s: Screen) -> Image.Image:
    paper, ink, grey, card = (
        ("#131314", "#e3e3e3", "#c4c7c5", "#1e1f20")
        if s.dark
        else ("#ffffff", "#1f1f1f", "#444746", "#f0f4f9")
    )
    k = s.width / 1080
    path, regular, bold = FONTS[s.font]
    im = Image.new("RGB", (s.width, round(2340 * k)), paper)
    d = ImageDraw.Draw(im)

    def put(text: str, y: int, size: int, fill: str, weight: str, x: int | None = None) -> None:
        font = ImageFont.truetype(path.format(weight), round(size * k))
        at = (s.width / 2, y * k) if x is None else (x * k, y * k)
        d.text(at, text, font=font, fill=fill, anchor="ma" if x is None else "la")

    d.ellipse([460 * k, 220 * k, 620 * k, 380 * k], fill="#a142f4")
    if s.circle:
        put(s.circle, 180, 170, "#ffffff", bold)
    if s.phone:
        put(s.phone, 485, 32, grey, regular)
    put(s.header, 420, 50, ink, regular)
    put(s.amount, 530, 130, ink, regular)
    if s.note:
        put(s.note, 740, 42, ink, regular)
    put(s.status, 850, 42, grey, regular)
    d.ellipse([380 * k, 862 * k, 415 * k, 897 * k], fill="#34a853")
    put(s.when, 930, 40, grey, regular)
    d.rounded_rectangle([60 * k, 1040 * k, 1020 * k, 2000 * k], 40 * k, fill=card)
    put("State Bank of India 1234", 1080, 44, ink, bold, 110)
    if s.ref is not None:
        put(s.ref_label, 1210, 40, ink, bold, 110)
        put(s.ref, 1270, 40, grey, regular, 110)
    put("To: ROHIT KUMAR", 1380, 40, ink, bold, 110)
    put("Google Pay • rohit.k@okaxis", 1440, 40, grey, regular, 110)
    put("From: PRIYA SHAH (State Bank of India)", 1550, 40, ink, bold, 110)
    put("Google Pay • priya.s@oksbi", 1610, 40, grey, regular, 110)
    if s.total is not None:
        put("Convenience fee", 2040, 40, grey, regular, 110)
        put("₹5.90", 2040, 40, grey, regular, 800)
        put("Total amount", 2110, 40, ink, bold, 110)
        put(s.total, 2110, 40, ink, bold, 800)
        put("Pay again", 2200, 40, ink, bold)
    put("Google transaction ID", 1720, 40, ink, bold, 110)
    put("CICAgFakeFakeAB", 1780, 40, grey, regular, 110)
    return im


def encode(im: Image.Image, kind: str = "PNG") -> bytes:
    out = io.BytesIO()
    im.convert("RGB").save(out, kind)
    return out.getvalue()


def screenshot(s: Screen | None = None, kind: str = "PNG") -> bytes:
    return encode(draw(s or Screen()), kind)
