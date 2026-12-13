"""Reads an SBI .xlsx statement and proves it was read completely.

All or nothing: any row that doesn't fit, any break in the running balance, or
any difference from the bank's own summary rejects the file (StatementError).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date
from typing import Any

from .config import StatementConfig, get_config
from .describe import Details, describe
from .readers import Sheet

_AMOUNT = re.compile(r"(-)?([0-9][0-9,]*)(?:\.([0-9]{1,2}))?\s*(CR|DR)?", re.IGNORECASE)
_DATE = re.compile(r"([0-9]{2})[/-]([0-9]{2})[/-]([0-9]{4})")
_LABEL = re.compile(r"\s*(.+?)\s*:\s*(.*?)\s*", re.DOTALL)


class StatementError(Exception):
    """Why a file was rejected: a fixed code and a row number, never cell contents."""

    def __init__(self, code: str, row: int | None = None) -> None:
        super().__init__(code if row is None else f"{code} at row {row}")
        self.code = code
        self.row = row


@dataclass(frozen=True)
class Line:
    # Excel row number, for messages.
    row: int
    day: date
    direction: str
    amount_paise: int
    balance_paise: int
    details: Details
    # For masked diagnostics only. Never leaves this process.
    raw_details: str


@dataclass(frozen=True)
class Statement:
    account_last4: str
    period_start: date
    period_end: date
    # True when the statement was made on its last day: more may happen later that day.
    last_day_partial: bool
    opening_paise: int
    closing_paise: int
    # Oldest first.
    lines: tuple[Line, ...]


def _text(value: Any) -> str:
    return "" if value is None else str(value).strip()


def parse_paise(text: str) -> int | None:
    """ "1,250.50" -> 125050, "12.00DR" -> -1200. String maths only, no floats."""
    m = _AMOUNT.fullmatch(text.strip())
    if not m:
        return None
    minus, rupees, paise, suffix = m.groups()
    value = int(rupees.replace(",", "")) * 100 + int((paise or "").ljust(2, "0"))
    negative = bool(minus) != ((suffix or "").upper() == "DR")
    return -value if negative else value


def parse_day(text: str) -> date | None:
    m = _DATE.fullmatch(text.strip())
    if not m:
        return None
    try:
        return date(int(m[3]), int(m[2]), int(m[1]))
    except ValueError:
        return None


def _find_table(sheets: list[Sheet], cfg: StatementConfig) -> tuple[Sheet, int, dict[str, int]]:
    """The sheet, the index of its title row, and which column is which."""
    for sheet in sheets:
        for i, row in enumerate(sheet):
            titles = [" ".join(_text(c).lower().split()) for c in row]
            if all(title in titles for title in cfg.columns.values()):
                return sheet, i, {key: titles.index(t) for key, t in cfg.columns.items()}
    raise StatementError("no_table")


def _read_labels(rows: Sheet, cfg: StatementConfig) -> dict[str, str]:
    wanted = {title: key for key, title in cfg.labels.items()}
    found: dict[str, str] = {}
    for row in rows:
        for cell in row:
            if m := _LABEL.fullmatch(_text(cell)):
                key = wanted.get(" ".join(m[1].lower().split()))
                if key:
                    found.setdefault(key, m[2])
    for key in wanted.values():
        if key not in found:
            raise StatementError(f"missing_{key}")
    return found


def _read_line(row: list[Any], number: int, cols: dict[str, int]) -> Line:
    def cell(key: str) -> str:
        return _text(row[cols[key]])

    day = parse_day(cell("date"))
    if day is None:
        raise StatementError("bad_date", number)
    debit, credit = cell("debit"), cell("credit")
    if bool(debit) == bool(credit):
        raise StatementError("bad_amount", number)
    amount = parse_paise(debit or credit)
    if amount is None or amount <= 0:
        raise StatementError("bad_amount", number)
    balance = parse_paise(cell("balance"))
    if balance is None:
        raise StatementError("bad_balance", number)
    raw = str(row[cols["details"]] or "")
    return Line(
        row=number,
        day=day,
        direction="debit" if debit else "credit",
        amount_paise=amount,
        balance_paise=balance,
        details=describe(raw),
        raw_details=raw,
    )


def _signed(line: Line) -> int:
    return line.amount_paise if line.direction == "credit" else -line.amount_paise


def _chain_break(lines: list[Line], opening: int) -> int | None:
    """Row of the first line whose balance doesn't follow from the one before."""
    balance = opening
    for line in lines:
        balance += _signed(line)
        if balance != line.balance_paise:
            return line.row
    return None


def _oldest_first(lines: list[Line], opening: int) -> list[Line]:
    """Puts lines in the order their balances prove, whichever way the file runs."""
    newest_first = len(lines) > 1 and lines[0].day > lines[-1].day
    likely, other = (lines[::-1], lines) if newest_first else (lines, lines[::-1])
    broken_at = _chain_break(likely, opening)
    if broken_at is None:
        return likely
    if _chain_break(other, opening) is None:
        return other
    raise StatementError("balance_chain", broken_at)


def _read_summary(sheet: Sheet, start: int, cfg: StatementConfig) -> dict[str, int]:
    """The block after the transactions: title, column titles, values."""
    rows = [(i, r) for i, r in enumerate(sheet[start:], start) if any(_text(c) for c in r)]
    if not rows or not _text(rows[0][1][0]).lower().startswith(cfg.summary_title):
        # Something other than the summary follows the table: we may have missed lines.
        raise StatementError("unexpected_row", rows[0][0] + 1 if rows else None)
    if len(rows) < 3:
        raise StatementError("no_summary")
    titles = [" ".join(_text(c).lower().split()) for c in rows[1][1]]
    values: dict[str, int] = {}
    for key, prefix in cfg.summary_columns.items():
        at = [i for i, t in enumerate(titles) if re.match(rf"{re.escape(prefix)}(?![a-z])", t)]
        if key.endswith("_total"):  # "total d" must match "total debits"
            at = [i for i, t in enumerate(titles) if t.startswith(prefix)]
        text = _text(rows[2][1][at[0]]) if len(at) == 1 else ""
        if key.endswith("_count"):
            number = int(text) if re.fullmatch(r"[0-9]+", text) else None
        else:
            number = parse_paise(text)
        if number is None:
            raise StatementError(f"summary_{key}", rows[2][0] + 1)
        values[key] = number
    return values


def _check_summary(lines: list[Line], summary: dict[str, int]) -> None:
    for side in ("debit", "credit"):
        amounts = [line.amount_paise for line in lines if line.direction == side]
        if len(amounts) != summary[f"{side}_count"]:
            raise StatementError(f"{side}_count_differs")
        if sum(amounts) != summary[f"{side}_total"]:
            raise StatementError(f"{side}_total_differs")
    if summary["opening"] + sum(map(_signed, lines)) != summary["closing"]:
        raise StatementError("closing_differs")


def parse_statement(sheets: list[Sheet], cfg: StatementConfig | None = None) -> Statement:
    cfg = cfg or get_config()
    sheet, title_row, cols = _find_table(sheets, cfg)
    labels = _read_labels(sheet[:title_row], cfg)

    digits = re.sub(r"\s", "", labels["account_number"])
    if not re.fullmatch(r"[0-9]{6,20}", digits):
        raise StatementError("bad_account_number")
    made_on = parse_day(labels["statement_date"])
    days = [parse_day(p) for p in re.split(r"\s+to\s+", labels["period"], flags=re.IGNORECASE)]
    if made_on is None or len(days) != 2 or days[0] is None or days[1] is None:
        raise StatementError("bad_period")
    start, end = days[0], min(days[1], made_on)
    if start > end:
        raise StatementError("bad_period")

    lines: list[Line] = []
    at = title_row + 1
    while at < len(sheet) and any(_text(c) for c in sheet[at]):
        line = _read_line(sheet[at], at + 1, cols)
        if not start <= line.day <= end:
            raise StatementError("date_outside_period", line.row)
        lines.append(line)
        at += 1

    summary = _read_summary(sheet, at, cfg)
    ordered = _oldest_first(lines, summary["opening"])
    _check_summary(ordered, summary)
    return Statement(
        account_last4=digits[-4:],
        period_start=start,
        period_end=end,
        last_day_partial=end == made_on,
        opening_paise=summary["opening"],
        closing_paise=summary["closing"],
        lines=tuple(ordered),
    )
