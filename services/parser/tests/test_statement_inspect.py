"""Layout inspection: finds the format, and never shows anything personal. Data is made up."""

import io
from datetime import datetime

import msoffcrypto
import openpyxl
import pytest
from msoffcrypto.format.ooxml import OOXMLFile
from PIL import Image

from cashlit_parser.statement import inspect as ins
from cashlit_parser.statement.masking import mask

HEADER = [
    "Txn Date",
    "Value Date",
    "Description",
    "Ref No./Cheque No.",
    "Debit",
    "Credit",
    "Balance",
]
LINE = [
    "5 Dec 2026",
    "5 Dec 2026",
    "TO TRANSFER-UPI/DR/612345678901/ROHIT K/SBIN/rohit.k@okbank/Lunch",
    "TRANSFER TO 4897",
    "1,250.00",
    "",
    "48,310.55",
]
NAME_ROW = ["Account Name", "Ms. ASHA VERMA"]
SECRETS = [
    "ROHIT",
    "rohit",
    "okbank",
    "ASHA",
    "VERMA",
    "612345678901",
    "4897",
    "1,250",
    "48,310",
    "Lunch",
]


def no_password() -> str:
    raise AssertionError("should not ask for a password")


def assert_masked(output: str) -> None:
    for secret in SECRETS:
        assert secret not in output


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Txn Date", "Txn Date"),
        ("ROHIT Kumar 1,250.00", "XXXXX Xxxxx 9,999.99"),
        ("UPI/DR/6123/rohit@ok", "UPI/DR/9999/xxxxx@xx"),
        ("UPIROHIT", "XXXXXXXX"),  # a kept word glued to a name is not kept
        ("SBIN0001234", "XXXX9999999"),
        ("₹५०० रोहित", "₹999 xxxxx"),
        ("no\u00e9l", "xxxx"),
    ],
)
def test_mask(text, expected):
    assert mask(text) == expected


@pytest.mark.parametrize(("sep", "name"), [("\t", "tab"), (",", "comma")])
def test_delimited_text(sep, name):
    import csv

    buf = io.StringIO()
    csv.writer(buf, delimiter=sep).writerows([NAME_ROW, [], HEADER, LINE, LINE])
    out = ins.render(ins.inspect_bytes(buf.getvalue().encode(), no_password))
    assert "type: delimited text" in out
    assert f"delimiter: {name}" in out
    assert '"Txn Date" | "Value Date" | "Description"' in out
    assert '"9,999.99" | ∅ | "99,999.99"' in out
    assert_masked(out)


def test_html_saved_as_xls():
    cells = "".join(f"<td>{c}</td>" for c in LINE)
    data = f"<html><table><tr>{cells}</tr></table></html>".encode("utf-16")
    out = ins.render(ins.inspect_bytes(data, no_password))
    assert "type: HTML table" in out
    assert "encoding: utf-16" in out
    assert_masked(out)


def xlsx_bytes() -> bytes:
    book = openpyxl.Workbook()
    book.active.title = "ASHA VERMA"
    for row in (NAME_ROW, HEADER, LINE, [datetime(2026, 12, 5), None, "ROHIT", 4897, 1250.5]):
        book.active.append(row)
    buf = io.BytesIO()
    book.save(buf)
    return buf.getvalue()


def test_xlsx_shows_cell_types_but_not_sheet_names():
    out = ins.render(ins.inspect_bytes(xlsx_bytes(), no_password))
    assert "type: Excel (.xlsx)" in out
    assert '<datetime> | ∅ | "XXXXX" | <int 9999> | <float 9999.9>' in out
    assert_masked(out)


def test_password_protected_excel():
    buf = io.BytesIO()
    OOXMLFile(io.BytesIO(xlsx_bytes())).encrypt("s3cret", buf)
    assert msoffcrypto.OfficeFile(buf).is_encrypted()
    out = ins.render(ins.inspect_bytes(buf.getvalue(), lambda: "s3cret"))
    assert "password protected: yes" in out
    assert_masked(out)
    with pytest.raises(ins.InspectError, match="password"):
        ins.inspect_bytes(buf.getvalue(), lambda: "wrong")


def test_scanned_pdf_is_reported():
    buf = io.BytesIO()
    Image.new("RGB", (200, 200), "white").save(buf, "PDF")
    out = ins.render(ins.inspect_bytes(buf.getvalue(), no_password))
    assert "type: PDF" in out
    assert "scanned image" in out


def test_long_files_are_shortened():
    data = "\n".join("\t".join(LINE) for _ in range(200)).encode()
    out = ins.render(ins.inspect_bytes(data, no_password))
    assert "… 150 more rows …" in out
    assert len(out.splitlines()) < 60


def test_errors_never_show_the_file(tmp_path, capsys, monkeypatch):
    monkeypatch.delenv("INIT_CWD", raising=False)
    bad = tmp_path / "ASHA VERMA.xlsx"
    bad.write_bytes(b"PK ROHIT 612345678901")
    assert ins.main([str(bad)]) == 1
    assert ins.main([str(tmp_path / "ROHIT.csv")]) == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "BadZipFile" in captured.err
    assert_masked(captured.err)
