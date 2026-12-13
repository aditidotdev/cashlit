"""Statement parser command.

    npm run statement:check -- FILE     counts only, nothing personal, nothing saved
    python -m cashlit_parser.statement FILE --json
                                        fields as JSON on stdout; password on stdin

With --json the output is always one JSON object with "ok". It holds payees and
amounts, so it goes to the import script through a pipe, never to a file or log.
"""

from __future__ import annotations

import argparse
import getpass
import json
import logging
import sys
import warnings
from collections import Counter
from pathlib import Path
from typing import Any

from .masking import mask, shape
from .readers import FileError, Sheet, load_sheets, read_file
from .sbi import Statement, StatementError, parse_statement


def to_json(s: Statement) -> dict[str, Any]:
    return {
        "ok": True,
        "accountLast4": s.account_last4,
        "periodStart": s.period_start.isoformat(),
        "periodEnd": s.period_end.isoformat(),
        "lastDayPartial": s.last_day_partial,
        "openingPaise": s.opening_paise,
        "closingPaise": s.closing_paise,
        "lines": [
            {
                "row": line.row,
                "date": line.day.isoformat(),
                "direction": line.direction,
                "amountPaise": line.amount_paise,
                "balancePaise": line.balance_paise,
                "method": line.details.method,
                "refNo": line.details.ref_no,
                "payee": line.details.payee,
                "upiId": line.details.upi_id,
                "note": line.details.note,
                "kind": line.details.kind,
                "recognised": line.details.recognised,
            }
            for line in s.lines
        ],
    }


def check_report(s: Statement) -> str:
    """Safe to paste elsewhere: counts, dates and masked shapes only."""
    unknown = [line for line in s.lines if not line.details.recognised]
    refs = Counter((line.details.ref_no, line.direction) for line in s.lines if line.details.ref_no)
    kinds = Counter(line.details.kind or line.details.method for line in s.lines)
    nameless = [x for x in s.lines if x.details.method == "upi" and not x.details.payee]
    out = [
        "OK: every row was read, balances follow on, and totals match the bank's summary.",
        f"period: {s.period_start} to {s.period_end}"
        + (" (last day may be incomplete)" if s.last_day_partial else ""),
        f"lines: {len(s.lines)}",
        *(f"  {n} {label}" for label, n in kinds.most_common()),
        f"UPI without a payee: {len(nameless)}",
        f"reference numbers used twice in one direction: {sum(n > 1 for n in refs.values())}",
        f"not recognised (kept, text saved as the note): {len(unknown)}",
    ]
    shapes = Counter(
        (line.direction, line.details.method, shape(line.raw_details)) for line in unknown
    )
    out += [
        f"{n:>5} x {side:<6} {method:<10} {text}"
        for (side, method, text), n in shapes.most_common()
    ]
    return "\n".join(out)


def failed_row(sheets: list[Sheet], number: int) -> str:
    for sheet in sheets:
        if number <= len(sheet):
            cells = ("∅" if c is None else repr(mask(str(c))) for c in sheet[number - 1])
            return f"row {number}, masked: " + " | ".join(cells)
    return ""


def _prompt() -> str:
    if not sys.stdin.isatty():
        raise FileError("needs_password", "The file has a password: run this in a terminal.")
    return getpass.getpass("File password (not shown, not saved): ")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="statement:check")
    parser.add_argument("file", type=Path)
    parser.add_argument("--json", action="store_true", help="fields as JSON, password on stdin")
    args = parser.parse_args(argv)
    # Library warnings can quote cells.
    warnings.simplefilter("ignore")
    logging.disable(logging.CRITICAL)

    ask = (lambda: sys.stdin.readline().rstrip("\r\n")) if args.json else _prompt
    sheets: list[Sheet] = []
    row: int | None = None
    try:
        sheets = load_sheets(read_file(args.file), ask)
        statement = parse_statement(sheets)
        print(json.dumps(to_json(statement)) if args.json else check_report(statement))
        return 0
    except StatementError as err:
        code, message, row = err.code, f"Rejected: {err}. Nothing was saved.", err.row
    except FileError as err:
        code, message = err.code, str(err)
    except Exception as err:
        # Library messages can quote cells: name the type only.
        code, message = "unreadable", f"Could not read the file ({type(err).__name__})."
    if args.json:
        print(json.dumps({"ok": False, "error": code, "row": row}))
    else:
        print(message, file=sys.stderr)
        if row is not None:
            print(failed_row(sheets, row), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
