"""Shows how a screenshot is read, with every personal detail masked.

    npm run screenshot:inspect -- path/to/image

The output is meant to be safe to paste elsewhere: letters become x, digits
become 9, and only Google Pay's own words stay. Nothing is saved.
"""

from __future__ import annotations

import argparse
import logging
import sys
import warnings
from pathlib import Path

from ..statement.masking import mask
from .config import get_config
from .gpay import Fields, ScreenshotError, above_status, locate_amount, parse_lines
from .ocr import ImageError, load_image, read_lines

# Google Pay's own words. Never add one that could be part of a person's or shop's name.
KEEP = frozenset(
    """
    paid received completed successful payment failed pending processing declined cancelled
    google pay id txn banking again split expense share details view am pm
    """.split()
)


def found(fields: Fields) -> str:
    return ", ".join(f"{k}={'yes' if v is not None else 'no'}" for k, v in fields.to_json().items())


def report(data: bytes) -> str:
    config = get_config()
    im = load_image(data, config)
    lines = read_lines(im, config)
    out = [f"size after scaling: {im.width}x{im.height}", f"lines: {len(lines)}"]
    amount = locate_amount(im, above_status(lines, config), config)
    for n, line in enumerate(lines):
        sign = "  [amount: rupee sign found]" if amount and amount[0] == n else ""
        x, y, *_ = line.box
        out.append(
            f"{y:>5} {x:>5} h{line.height:<4} {line.confidence:>3.0f}%  "
            f"{mask(line.text, KEEP)}{sign}"
        )
    try:
        out += ["", "OK: " + found(parse_lines(im, lines, config))]
    except ScreenshotError as err:
        out += ["", f"Refused: {err.code}", found(err.fields)]
    return "\n".join(out)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="screenshot:inspect", description=__doc__)
    parser.add_argument("file", type=Path)
    args = parser.parse_args(argv)
    warnings.simplefilter("ignore")
    logging.disable(logging.CRITICAL)
    try:
        print(report(args.file.read_bytes()))
    except FileNotFoundError:
        print(
            "There's no such file. Check the name and its ending (.png, .jpg, .jpeg).",
            file=sys.stderr,
        )
        return 1
    except OSError:
        print("Can't open that file.", file=sys.stderr)
        return 1
    except ImageError as err:
        print(f"Can't read that image ({err.code}).", file=sys.stderr)
        return 1
    except Exception as err:
        # Messages can quote text from the image: name the type only.
        print(f"Could not read the image ({type(err).__name__}).", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
