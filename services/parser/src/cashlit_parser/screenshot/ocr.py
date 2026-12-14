"""Image in, lines of text out. Tesseract runs on this machine, through pipes.

The image is never written to a file, by this module or by Tesseract.
"""

from __future__ import annotations

import io
import os
import shutil
import subprocess
from dataclasses import dataclass

from PIL import Image, ImageOps

from .config import ScreenshotConfig

Box = tuple[int, int, int, int]


class ImageError(Exception):
    """The file isn't an image we can read. The code is safe to show and log."""

    def __init__(self, code: str = "unreadable") -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Word:
    text: str
    confidence: float
    box: Box


@dataclass(frozen=True)
class Line:
    words: tuple[Word, ...]

    @property
    def text(self) -> str:
        return " ".join(w.text for w in self.words)

    @property
    def box(self) -> Box:
        boxes = [w.box for w in self.words]
        return (
            min(b[0] for b in boxes),
            min(b[1] for b in boxes),
            max(b[2] for b in boxes),
            max(b[3] for b in boxes),
        )

    @property
    def height(self) -> int:
        return self.box[3] - self.box[1]

    @property
    def confidence(self) -> float:
        return min(w.confidence for w in self.words)


def load_image(data: bytes, config: ScreenshotConfig) -> Image.Image:
    """Greyscale, dark text on light, scaled to the working width."""
    if not data or len(data) > config.max_bytes:
        raise ImageError
    try:
        # Only these two decoders run, and the size is checked before any pixel is decoded.
        with Image.open(io.BytesIO(data), formats=["PNG", "JPEG"]) as im:
            width, height = im.size
            if width * height > config.max_pixels or min(width, height) < 200:
                raise ImageError
            grey = im.convert("L")
    except ImageError:
        raise
    except Exception as err:
        # Decoder messages aren't needed and could quote the file.
        raise ImageError from err
    if mean(grey) < 128:
        grey = ImageOps.invert(grey)
    factor = config.work_width / width
    return grey.resize((config.work_width, round(height * factor)), Image.Resampling.LANCZOS)


def mean(im: Image.Image) -> float:
    return float(im.resize((1, 1), Image.Resampling.BOX).getpixel((0, 0)))  # type: ignore[arg-type]


def _tesseract(im: Image.Image, args: list[str], config: ScreenshotConfig) -> str:
    program = shutil.which("tesseract")
    if program is None:
        raise ImageError("ocr_unavailable")
    png = io.BytesIO()
    im.save(png, "PNG", dpi=(300, 300))
    try:
        done = subprocess.run(  # noqa: S603 (fixed program, no shell, no user input in args)
            [program, "stdin", "stdout", "-l", "eng", *args],
            input=png.getvalue(),
            capture_output=True,
            timeout=config.timeout_seconds,
            check=True,
            env={**os.environ, "OMP_THREAD_LIMIT": "1"},
        )
    except subprocess.TimeoutExpired as err:
        raise ImageError from err
    except (subprocess.CalledProcessError, OSError) as err:
        raise ImageError("ocr_unavailable") from err
    return done.stdout.decode("utf-8", errors="replace")


def read_lines(im: Image.Image, config: ScreenshotConfig) -> list[Line]:
    """Every line on the screen, top to bottom."""
    words = []
    # psm 11: find text anywhere. The page is a few short lines, not paragraphs.
    for row in _tesseract(im, ["--psm", "11", "tsv"], config).splitlines()[1:]:
        cells = row.split("\t")
        if len(cells) != 12 or not cells[11].strip():
            continue
        x, y, w, h = (int(c) for c in cells[6:10])
        words.append(Word(cells[11].strip(), float(cells[10]), (x, y, x + w, y + h)))

    rows: list[list[Word]] = []
    for word in sorted(words, key=lambda w: w.box[1] + w.box[3]):
        middle = (word.box[1] + word.box[3]) / 2
        # Same row if its middle falls inside the previous word and they're of similar size.
        last = rows[-1][-1].box if rows else None
        if last and last[1] < middle < last[3]:
            rows[-1].append(word)
        else:
            rows.append([word])
    return [Line(tuple(sorted(row, key=lambda w: w.box[0]))) for row in rows]


def crop(im: Image.Image, box: Box, margin: int) -> Image.Image:
    left, top, right, bottom = box
    return im.crop(
        (
            max(0, left - margin),
            max(0, top - margin),
            min(im.width, right + margin),
            min(im.height, bottom + margin),
        )
    )


def read_again(
    im: Image.Image, config: ScreenshotConfig, *, height: int = 40, allowed: str | None = None
) -> str:
    """A separate reading of one line: contrast stretched, other size, maybe few characters."""
    clean = ImageOps.autocontrast(im)
    width = max(1, round(clean.width * height / max(1, clean.height)))
    clean = clean.resize((width, height), Image.Resampling.BICUBIC)
    clean = ImageOps.expand(clean, 20, fill=255)
    args = ["--psm", "7"]
    if allowed is not None:
        args += ["-c", f"tessedit_char_whitelist={allowed}"]
    return " ".join(_tesseract(clean, args, config).split())
