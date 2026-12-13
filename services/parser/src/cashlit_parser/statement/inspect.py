"""Prints the layout of a statement file with every personal detail masked.

    npm run statement:inspect -- path/to/file

The output is meant to be safe to paste elsewhere, so this module never prints
the file name, a raw cell, or a library's error message (those can quote cells).
"""

from __future__ import annotations

import argparse
import csv
import getpass
import io
import logging
import os
import sys
import warnings
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date, datetime, time
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

from .masking import mask

MAX_BYTES = 20 * 1024 * 1024
OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
HEAD_ROWS = 40
TAIL_ROWS = 10

AskPassword = Callable[[], str]


class InspectError(Exception):
    """Something the user can act on. The message never contains file content."""


@dataclass
class Layout:
    """One readable block of a file: a sheet, a page or the whole text."""

    title: str
    rows: list[list[Any]]


@dataclass
class Inspection:
    kind: str
    facts: list[str] = field(default_factory=list)
    layouts: list[Layout] = field(default_factory=list)


def describe_cell(value: Any) -> str:
    """Masked cell, tagged with its type when it isn't plain text."""
    if value is None or value == "":
        return "∅"
    if isinstance(value, bool):
        return "<bool>"
    if isinstance(value, datetime | date | time):
        return f"<{type(value).__name__}>"
    if isinstance(value, int | float):
        return f"<{type(value).__name__} {mask(str(value))}>"
    # Mask first, then make stray tabs and line breaks visible.
    text = mask(str(value))
    for raw, shown in (("\r", "\\r"), ("\n", "\\n"), ("\t", "\\t")):
        text = text.replace(raw, shown)
    return f'"{text}"'


# --- text: CSV, TSV, or HTML saved as .xls ----------------------------------


class _TableParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.rows: list[list[str]] = []
        self._cell: list[str] | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "tr":
            self.rows.append([])
        elif tag in ("td", "th"):
            self._cell = []

    def handle_endtag(self, tag: str) -> None:
        if tag in ("td", "th") and self._cell is not None:
            if not self.rows:
                self.rows.append([])
            self.rows[-1].append("".join(self._cell).strip())
            self._cell = None

    def handle_data(self, data: str) -> None:
        if self._cell is not None:
            self._cell.append(data)


def _decode(data: bytes) -> tuple[str, str]:
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16"), "utf-16"
    try:
        encoding = "utf-8-sig" if data.startswith(b"\xef\xbb\xbf") else "utf-8"
        return data.decode(encoding), encoding
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace"), "cp1252 (guess)"


def _inspect_text(data: bytes) -> Inspection:
    text, encoding = _decode(data)
    facts = [f"encoding: {encoding}"]
    if "<table" in text.lower():
        parser = _TableParser()
        parser.feed(text)
        return Inspection("HTML table", facts, [Layout("table rows", parser.rows)])
    if "\0" in text:
        raise InspectError("This is a binary file of a type I don't know.")

    lines = text.splitlines()
    # The delimiter found on the most lines wins; header rows may not have any.
    names = {"\t": "tab", ",": "comma", ";": "semicolon", "|": "pipe"}
    hits = {d: sum(d in line for line in lines) for d in names}
    # Amounts contain commas ("1,250.00"), so any other common delimiter beats comma.
    others = {d: n for d, n in hits.items() if d != ","}
    best = max(others, key=lambda d: others[d])
    if others[best] < max(2, hits[","] // 2):
        best = ","
    facts += [f"delimiter: {names[best]}", f"line endings: {'CRLF' if chr(13) in text else 'LF'}"]
    rows = list(csv.reader(io.StringIO(text, newline=""), delimiter=best))
    return Inspection("delimited text", facts, [Layout("rows", rows)])


# --- Excel and PDF ----------------------------------------------------------


def _inspect_xlsx(data: bytes) -> Inspection:
    import openpyxl

    book = openpyxl.load_workbook(io.BytesIO(data), data_only=True)
    layouts = [
        Layout(f"sheet {i}", [list(r) for r in sheet.iter_rows(values_only=True)])
        for i, sheet in enumerate(book.worksheets, 1)
    ]
    return Inspection("Excel (.xlsx)", [f"sheets: {len(layouts)}"], layouts)


def _inspect_xls(data: bytes) -> Inspection:
    import xlrd

    # logfile: xlrd prints warnings to stdout by default.
    book = xlrd.open_workbook(file_contents=data, logfile=io.StringIO())
    layouts = []
    for i, sheet in enumerate(book.sheets(), 1):
        rows = []
        for r in range(sheet.nrows):
            is_date = [c.ctype == xlrd.XL_CELL_DATE for c in sheet.row(r)]
            values = sheet.row_values(r)
            # An old .xls stores dates as numbers; show them as dates.
            rows.append([datetime.min if d else v for d, v in zip(is_date, values, strict=True)])
        layouts.append(Layout(f"sheet {i}", rows))
    return Inspection("old Excel (.xls)", [f"sheets: {len(layouts)}"], layouts)


def _inspect_ole(data: bytes, ask_password: AskPassword) -> Inspection:
    """Old .xls, or any password-protected Excel file (same container)."""
    import msoffcrypto

    office = msoffcrypto.OfficeFile(io.BytesIO(data))
    if not office.is_encrypted():
        return _inspect_xls(data)
    plain = io.BytesIO()
    try:
        office.load_key(password=ask_password())
        office.decrypt(plain)
    except (
        msoffcrypto.exceptions.InvalidKeyError,
        msoffcrypto.exceptions.DecryptionError,
    ) as err:
        raise InspectError("That password doesn't open the file.") from err
    opened = plain.getvalue()
    inner = _inspect_xlsx(opened) if opened.startswith(b"PK") else _inspect_xls(opened)
    inner.facts.append("password protected: yes")
    return inner


def _open_pdf(data: bytes, password: str) -> Any:
    """The opened PDF, or None if it needs a (different) password."""
    import pdfplumber
    from pdfminer.pdfdocument import PDFPasswordIncorrect

    try:
        return pdfplumber.open(io.BytesIO(data), password=password)
    except Exception as err:
        causes = (err, err.__cause__, err.__context__, *err.args)
        if any(isinstance(c, PDFPasswordIncorrect) for c in causes):
            return None
        raise


def _inspect_pdf(data: bytes, ask_password: AskPassword) -> Inspection:
    pdf = _open_pdf(data, "")
    protected = pdf is None
    if protected:
        pdf = _open_pdf(data, ask_password())
        if pdf is None:
            raise InspectError("That password doesn't open the file.")
    with pdf:
        facts = [f"pages: {len(pdf.pages)}", f"password protected: {'yes' if protected else 'no'}"]
        layouts = []
        # The first two pages and the last show the header, a full page and the footer.
        wanted = sorted({0, 1, len(pdf.pages) - 1} & set(range(len(pdf.pages))))
        for i in wanted:
            page = pdf.pages[i]
            lines = (page.extract_text(layout=True) or "").splitlines()
            rows = [[line.rstrip()] for line in lines if line.strip()]
            layouts.append(Layout(f"page {i + 1}, text lines", rows))
            for n, table in enumerate(page.extract_tables(), 1):
                layouts.append(Layout(f"page {i + 1}, table {n}", table))
    if not any(layout.rows for layout in layouts):
        facts.append("no text found: this PDF may be a scanned image")
    return Inspection("PDF", facts, layouts)


# --- entry points -----------------------------------------------------------


def inspect_bytes(data: bytes, ask_password: AskPassword) -> Inspection:
    """Picks the reader from the file's first bytes, never from its extension."""
    if not data:
        raise InspectError("The file is empty.")
    if b"%PDF" in data[:1024]:
        return _inspect_pdf(data, ask_password)
    if data.startswith(b"PK"):
        return _inspect_xlsx(data)
    if data.startswith(OLE_MAGIC):
        return _inspect_ole(data, ask_password)
    return _inspect_text(data)


def render(result: Inspection) -> str:
    out = [f"type: {result.kind}", *result.facts]
    for layout in result.layouts:
        total = len(layout.rows)
        widest = max((len(r) for r in layout.rows), default=0)
        out += ["", f"--- {layout.title}: {total} rows, up to {widest} columns"]
        for n, row in enumerate(layout.rows, 1):
            if HEAD_ROWS < n <= total - TAIL_ROWS:
                if n == HEAD_ROWS + 1:
                    out.append(f"  … {total - HEAD_ROWS - TAIL_ROWS} more rows …")
                continue
            out.append(f"{n:>4}: " + " | ".join(describe_cell(c) for c in row))
    return "\n".join(out)


def _ask_password() -> str:
    if not sys.stdin.isatty():
        raise InspectError("The file has a password: run this by hand in a terminal.")
    return getpass.getpass("File password (not shown, not saved): ")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="statement:inspect", description=__doc__)
    parser.add_argument("file", type=Path)
    args = parser.parse_args(argv)
    # npm runs scripts from the repo root; INIT_CWD is where the user typed the command.
    path = Path(os.environ.get("INIT_CWD", ".")) / args.file.expanduser()
    # openpyxl and pdfminer warnings can quote cells; our own output says enough.
    warnings.simplefilter("ignore")
    logging.disable(logging.CRITICAL)
    try:
        if not path.is_file():
            raise InspectError("There's no file at that path.")
        if path.stat().st_size > MAX_BYTES:
            raise InspectError("The file is over 20 MB, too big for a statement.")
        print(render(inspect_bytes(path.read_bytes(), _ask_password)))
    except InspectError as err:
        print(err, file=sys.stderr)
        return 1
    except Exception as err:
        # Library messages can quote cell contents: name the type only.
        print(f"Could not read the file ({type(err).__name__}).", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
