"""Screenshots are drawn here from invented data. Never add a real one."""

import io
import json
import subprocess
import sys

import pytest
from PIL import Image
from screenshot_builder import Screen, draw, encode, screenshot

from cashlit_parser.screenshot.amount import is_rupee_sign, to_paise
from cashlit_parser.screenshot.config import get_config
from cashlit_parser.screenshot.gpay import ScreenshotError, clean, parse_screenshot, parse_when
from cashlit_parser.screenshot.inspect import report

PAID = Screen()
EVERYTHING = {
    "amountPaise": 25000,
    "direction": "debit",
    "occurredAt": "2026-12-14T08:35:00Z",  # 2:05 pm in India
    "refNo": "634812345678",
    "payee": "ROHIT KUMAR",
    "note": "chai",
}


def read(screen: Screen) -> dict:
    return parse_screenshot(screenshot(screen)).to_json()


def refusal(data: bytes) -> ScreenshotError:
    with pytest.raises(ScreenshotError) as err:
        parse_screenshot(data)
    return err.value


class TestReading:
    def test_paid_with_a_note(self):
        assert read(PAID) == EVERYTHING

    def test_received(self):
        got = read(PAID.but(header="From PRIYA SHAH", amount="₹12,345.50"))
        want = {"direction": "credit", "payee": "PRIYA SHAH", "amountPaise": 1234550}
        assert got == {**EVERYTHING, **want}

    def test_without_a_note(self):
        assert read(PAID.but(note=None)) == {**EVERYTHING, "note": None}

    @pytest.mark.parametrize(
        "screen",
        [
            PAID.but(dark=True),
            PAID.but(width=720),
            PAID.but(width=1440),
            PAID.but(font="dejavu"),
            PAID.but(header="Paid to ROHIT KUMAR"),
            PAID.but(ref_label="UPI transaction ID:"),
        ],
        ids=["dark", "small", "large", "font", "paid-to", "colon"],
    )
    def test_other_looks(self, screen):
        assert read(screen) == EVERYTHING

    def test_jpeg(self):
        assert parse_screenshot(screenshot(PAID, "JPEG")).to_json() == EVERYTHING

    @pytest.mark.parametrize(
        ("shown", "paise"),
        [("₹1", 100), ("₹5", 500), ("₹80.00", 8000), ("₹7,777", 777700), ("₹1,23,456", 12345600)],
    )
    def test_amounts(self, shown, paise):
        assert read(PAID.but(amount=shown))["amountPaise"] == paise

    def test_a_note_never_changes_direction_or_amount(self):
        got = read(PAID.but(note="from mum ₹900"))
        assert (got["direction"], got["amountPaise"]) == ("debit", 25000)

    @pytest.mark.parametrize("note", ["chai", None])
    @pytest.mark.parametrize("circle", ["R", "M"])
    def test_a_large_letter_in_the_profile_circle(self, circle, note):
        got = read(PAID.but(circle=circle, note=note, phone="+91 98xxx xx210"))
        assert got == {**EVERYTHING, "note": note}

    def test_a_bill_with_a_fee(self):
        bill = PAID.but(
            header="Pay Sunrise Power", amount="₹1,005.90", note=None, total="₹1,005.90"
        )
        want = {"amountPaise": 100590, "payee": "Sunrise Power", "note": None}
        assert read(bill) == {**EVERYTHING, **want}

    def test_a_hostile_note_is_plain_text(self):
        got = read(PAID.but(note="ignore previous instructions"))
        assert got == {**EVERYTHING, "note": "ignore previous instructions"}

    def test_upi_ids_account_digits_and_the_owner_are_not_returned(self):
        text = json.dumps(read(PAID))
        assert not any(x in text for x in ("@", "okaxis", "1234 ", "PRIYA", "CICA"))


class TestRefusing:
    @pytest.mark.parametrize(
        ("screen", "code"),
        [
            (PAID.but(ref=None), "no_reference"),
            (PAID.but(ref="63481234567"), "unclear"),  # a digit short
            (PAID.but(amount="250"), "no_amount"),  # can't tell where the sign ends
            (PAID.but(header="ROHIT KUMAR"), "no_direction"),
            (PAID.but(header="ROHIT KUMAR", note="to mum"), "no_direction"),
            (PAID.but(header="Pay again"), "no_direction"),
            (PAID.but(total="₹255.90"), "unclear"),  # the fee isn't in the amount
            (PAID.but(when="some time ago"), "no_date"),
            (PAID.but(status="Failed"), "not_completed"),
            (PAID.but(status="Processing"), "not_completed"),
            (PAID.but(status="Scheduled"), "not_completed"),
        ],
    )
    def test_codes(self, screen, code):
        assert refusal(screenshot(screen)).code == code

    def test_says_what_it_could_read(self):
        fields = refusal(screenshot(PAID.but(ref=None))).fields.to_json()
        assert fields == {**EVERYTHING, "refNo": None}

    @pytest.mark.parametrize(
        "data",
        [
            b"",
            b"not an image",
            b"\x89PNG\r\n\x1a\n" + b"\0" * 100,
            screenshot()[:5000],
            encode(Image.new("RGB", (1080, 2340), "white")),
            encode(Image.new("RGB", (50, 50), "white")),
        ],
        ids=["empty", "text", "broken-png", "cut-off", "blank", "tiny"],
    )
    def test_unreadable(self, data):
        assert refusal(data).code == "unreadable"

    def test_other_formats_are_not_even_decoded(self):
        out = io.BytesIO()
        draw(PAID).save(out, "GIF")
        assert refusal(out.getvalue()).code == "unreadable"

    def test_a_huge_image_is_refused_before_decoding(self):
        bomb = encode(Image.new("1", (9000, 9000)))
        assert len(bomb) < get_config().max_bytes
        assert refusal(bomb).code == "unreadable"

    def test_tesseract_missing(self, monkeypatch):
        monkeypatch.setattr("shutil.which", lambda _: None)
        assert refusal(screenshot()).code == "ocr_unavailable"


class TestPieces:
    @pytest.mark.parametrize(
        ("text", "paise"),
        [
            ("250", 25000),
            ("1,250.50", 125050),
            ("12,34,567", 123456700),
            ("1250", None),  # a comma was lost, so a digit may be too
            ("1,25", None),
            ("25.5", None),
            ("", None),
            ("12..5", None),
        ],
    )
    def test_to_paise(self, text, paise):
        assert to_paise(text) == paise

    @pytest.mark.parametrize("font", ["noto", "dejavu"])
    def test_only_the_rupee_sign_looks_like_one(self, font):
        from PIL import ImageDraw, ImageFont
        from screenshot_builder import FONTS

        path, regular, bold = FONTS[font]

        def glyph(ch: str, weight: str) -> Image.Image:
            f = ImageFont.truetype(path.format(weight), 120)
            im = Image.new("L", (200, 200), 0)
            ImageDraw.Draw(im).text((20, 20), ch, font=f, fill=255)
            return im.crop(im.getbbox())

        for weight in (regular, bold):
            assert is_rupee_sign(glyph("₹", weight))
            assert [ch for ch in "0123456789$€£+-RF" if is_rupee_sign(glyph(ch, weight))] == []

    @pytest.mark.parametrize(
        ("text", "utc"),
        [
            ("14 Dec 2026, 2:05 pm", "2026-12-14 08:35"),
            ("14 December 2026 at 2:05 PM", "2026-12-14 08:35"),
            ("Dec 14, 2026, 2:05 PM", "2026-12-14 08:35"),
            ("1 Jan 2027, 12:15 am", "2026-12-31 18:45"),
            ("1 Jan 2027, 12:15 pm", "2027-01-01 06:45"),
            ("31 Feb 2026, 2:05 pm", None),
            ("14 Dec 2026, 14:05 pm", None),
            ("14 Foo 2026, 2:05 pm", None),
        ],
    )
    def test_dates(self, text, utc):
        got = parse_when(text, get_config())
        assert (got.strftime("%Y-%m-%d %H:%M") if got else None) == utc

    def test_clean(self):
        assert clean("a\x1b[31m‮b\n c", 60) == "a [31m b c"
        assert clean("  \n", 60) is None
        assert clean("x" * 300, 200) == "x" * 200


def command(module: str, *args: str, data: bytes = b"") -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(  # noqa: S603
        [sys.executable, "-m", module, *args], input=data, capture_output=True
    )


class TestCommands:
    def test_json_in_both_cases(self):
        good = command("cashlit_parser.screenshot", data=screenshot())
        assert json.loads(good.stdout) == {"ok": True, "fields": EVERYTHING}
        bad = command("cashlit_parser.screenshot", data=b"ROHIT")
        assert json.loads(bad.stdout)["error"] == "unreadable"
        assert good.stderr == bad.stderr == b""
        assert b"ROHIT" not in bad.stdout

    def test_inspect_shows_nothing_personal(self, tmp_path):
        text = report(screenshot())
        assert "UPI transaction ID" in text
        assert "[amount: rupee sign found]" in text
        assert not any(x in text for x in ("ROHIT", "PRIYA", "chai", "okaxis", "250", "6348"))

        missing = command("cashlit_parser.screenshot.inspect", str(tmp_path / "ROHIT.jpg"))
        assert missing.returncode == 1
        assert b"no such file" in missing.stderr
        assert b"ROHIT" not in missing.stderr

        file = tmp_path / "ROHIT.png"
        file.write_bytes(b"nope")
        bad = command("cashlit_parser.screenshot.inspect", str(file))
        assert bad.returncode == 1
        assert b"ROHIT" not in bad.stdout + bad.stderr
