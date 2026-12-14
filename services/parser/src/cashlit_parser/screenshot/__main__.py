"""Screenshot parser command, started by the API for each image.

    python -m cashlit_parser.screenshot < IMAGE

Prints one JSON object with "ok". It holds names and amounts, so it goes to the
API through a pipe, never to a file or log. The image is only held in memory.
"""

from __future__ import annotations

import json
import logging
import sys
import warnings

from .config import get_config
from .gpay import Fields, ScreenshotError, parse_screenshot


def main() -> int:
    # Library warnings aren't needed and could quote the image's metadata.
    warnings.simplefilter("ignore")
    logging.disable(logging.CRITICAL)
    try:
        data = sys.stdin.buffer.read(get_config().max_bytes + 1)
        print(json.dumps({"ok": True, "fields": parse_screenshot(data).to_json()}))
    except ScreenshotError as err:
        print(json.dumps({"ok": False, "error": err.code, "fields": err.fields.to_json()}))
    except Exception:
        # Nothing about the cause: messages can quote text from the image.
        print(json.dumps({"ok": False, "error": "unreadable", "fields": Fields().to_json()}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
