"""Opens statement files: size check, password, then plain rows of cells."""

from __future__ import annotations

import io
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

import msoffcrypto
import openpyxl

MAX_BYTES = 20 * 1024 * 1024
OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
XLSX_MAGIC = b"PK"

AskPassword = Callable[[], str]
Sheet = list[list[Any]]


class FileError(Exception):
    """A file that can't be opened. `code` is fixed text; nothing comes from the file."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def read_file(given: Path) -> bytes:
    # npm runs scripts from the repo root; INIT_CWD is where the user typed the command.
    path = Path(os.environ.get("INIT_CWD", ".")) / given.expanduser()
    if not path.is_file():
        raise FileError("no_file", "There's no file at that path.")
    if path.stat().st_size > MAX_BYTES:
        raise FileError("too_big", "The file is over 20 MB, too big for a statement.")
    return path.read_bytes()


def decrypt(data: bytes, ask_password: AskPassword) -> tuple[bytes, bool]:
    """Opens a password-protected Excel file. Returns (bytes, was it protected?)."""
    if not data.startswith(OLE_MAGIC):
        return data, False
    office = msoffcrypto.OfficeFile(io.BytesIO(data))
    if not office.is_encrypted():
        return data, False
    plain = io.BytesIO()
    try:
        office.load_key(password=ask_password())
        office.decrypt(plain)
    except (
        msoffcrypto.exceptions.InvalidKeyError,
        msoffcrypto.exceptions.DecryptionError,
    ) as err:
        raise FileError("wrong_password", "That password doesn't open the file.") from err
    return plain.getvalue(), True


def xlsx_sheets(data: bytes) -> list[Sheet]:
    book = openpyxl.load_workbook(io.BytesIO(data), data_only=True)
    return [[list(r) for r in sheet.iter_rows(values_only=True)] for sheet in book.worksheets]


def load_sheets(data: bytes, ask_password: AskPassword) -> list[Sheet]:
    plain, _ = decrypt(data, ask_password)
    if not plain.startswith(XLSX_MAGIC):
        raise FileError("unsupported_type", "Only Excel (.xlsx) statements are supported.")
    return xlsx_sheets(plain)
