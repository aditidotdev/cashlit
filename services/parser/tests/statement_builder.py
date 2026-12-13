"""Builds made-up SBI statements in the bank's layout. No real data, ever."""

import io
from dataclasses import dataclass, field

import openpyxl
from msoffcrypto.format.ooxml import OOXMLFile

PASSWORD = "made-up"  # noqa: S105


def upi(ref: str, payee: str = "ROHIT K", kind: str = "DR", remark: str = "UPI") -> str:
    move = "WDL" if kind == "DR" else "DEP"
    tail = "4897691162095 AT 01234 EXAMPLEPUR"
    return f" {move} TFR   UPI/{kind}/{ref}/{payee}/SBIN/r\n ohit.k123/{remark}   {tail}"


def rupees(paise: int) -> str:
    return f"{paise // 100}.{paise % 100:02d}"


@dataclass
class Builder:
    """Lines are (date "dd/mm/yyyy", details, signed paise). Balances are worked out."""

    lines: list[tuple[str, str, int]]
    opening: int = 100_000
    start: str = "01-12-2026"
    end: str = "10-12-2026"
    made_on: str = "11-12-2026"
    account: str = "00000012345"
    newest_first: bool = False
    # Changes to the finished rows, e.g. to break them: called with the list of rows.
    tamper: list = field(default_factory=list)

    def rows(self) -> list[list[str | None]]:
        balance = self.opening
        table = []
        for day, details, paise in self.lines:
            balance += paise
            out, into = (rupees(-paise), None) if paise < 0 else (None, rupees(paise))
            table.append([day, details, None, out, into, rupees(balance)])
        if self.newest_first:
            table.reverse()
        debits = [-p for *_, p in self.lines if p < 0]
        credits = [p for *_, p in self.lines if p > 0]
        blank = [None] * 6

        def wide(*cells: str) -> list[str | None]:
            return [*cells, *blank][:6]

        rows = [
            blank,
            wide("Ms. Asha  Verma\nasha@example.com", "State Bank\nEXAMPLE"),
            wide(f"Date of Statement  :  {self.made_on}", "Branch Code  :  01234"),
            wide("Clear Balance  :  1.00CR", f"Account Number  :  {self.account}"),
            wide(f"Statement From  :  {self.start}  to  {self.end}"),
            ["Date", "Details", "Ref No/Cheque No", "Debit", "Credit", "Balance"],
            *table,
            blank,
            wide(f"Statement Summary : {self.start}  To  {self.end}"),
            [
                "Brought Forward (₹)",
                "Dr Count",
                "Cr Count",
                "Total Debits (₹)",
                "Total Credits (₹)",
                "Closing Balance (₹)",
            ],
            [
                rupees(self.opening) + "CR",
                str(len(debits)),
                str(len(credits)),
                f"{sum(debits) // 100:,}.{sum(debits) % 100:02d}",
                f"{sum(credits) // 100:,}.{sum(credits) % 100:02d}",
                rupees(balance) + "CR",
            ],
            blank,
            wide("Please do not share your ATM, Debit/Credit card number."),
        ]
        for change in self.tamper:
            change(rows)
        return rows

    def xlsx(self, password: str | None = PASSWORD) -> bytes:
        book = openpyxl.Workbook()
        for row in self.rows():
            book.active.append(row)
        plain = io.BytesIO()
        book.save(plain)
        if password is None:
            return plain.getvalue()
        locked = io.BytesIO()
        OOXMLFile(io.BytesIO(plain.getvalue())).encrypt(password, locked)
        return locked.getvalue()


FIRST_LINE = 6  # index in rows() of the first transaction (Excel row 7)


def sample(**over) -> Builder:
    lines = [
        ("01/12/2026", upi("612345678901"), -25_000),
        ("02/12/2026", upi("612345678902", "ASHA VE", "CR", "Rent"), 500_050),
        ("02/12/2026", upi("612345678903"), -2_000),
        ("05/12/2026", " ODD THING\n 99887766 FOO", -1_180),
    ]
    return Builder(**{"lines": lines, **over})
