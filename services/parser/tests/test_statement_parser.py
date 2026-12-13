"""The SBI statement parser on made-up files in the bank's layout."""

import io
import json
from datetime import date

import pytest
import yaml
from statement_builder import FIRST_LINE, PASSWORD, Builder, sample, upi

from cashlit_parser.paths import config_path
from cashlit_parser.statement import __main__ as cli
from cashlit_parser.statement.config import get_config
from cashlit_parser.statement.describe import describe
from cashlit_parser.statement.masking import shape
from cashlit_parser.statement.readers import FileError, load_sheets
from cashlit_parser.statement.sbi import StatementError, parse_paise, parse_statement

CASES = yaml.safe_load(config_path("statement.cases.yaml").read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", CASES, ids=lambda c: c["name"])
def test_details(case):
    assert vars(describe(case["text"])) == case["expect"]


def test_config_agrees_with_the_ledger():
    ledger = yaml.safe_load(config_path("ledger.yaml").read_text(encoding="utf-8"))
    rules = get_config().details
    assert rules.max_payee_chars == ledger["limits"]["max_payee_chars"]
    assert rules.max_note_chars == ledger["limits"]["max_note_chars"]
    methods = {"upi", rules.default_method, *(r.method for r in rules.rules)}
    assert methods <= set(ledger["payment_methods"])


@pytest.mark.parametrize(
    ("text", "paise"),
    [
        ("250.00", 25_000),
        ("0.05", 5),
        ("9,99,999.99", 99_999_999),
        ("12.5", 1_250),
        ("7", 700),
        ("12.00CR", 1_200),
        ("12.00DR", -1_200),
        ("-12.00", -1_200),
        ("12.345", None),
        ("", None),
        ("1e5", None),
        ("१२", None),
    ],
)
def test_parse_paise(text, paise):
    assert parse_paise(text) == paise


def test_reads_everything():
    s = parse_statement(load_sheets(sample().xlsx(), lambda: PASSWORD))
    assert (s.account_last4, s.period_start, s.period_end) == (
        "2345",
        date(2026, 12, 1),
        date(2026, 12, 10),
    )
    assert not s.last_day_partial
    assert (s.opening_paise, s.closing_paise) == (100_000, 571_870)
    assert [(x.row, x.day.day, x.direction, x.amount_paise) for x in s.lines] == [
        (7, 1, "debit", 25_000),
        (8, 2, "credit", 500_050),
        (9, 2, "debit", 2_000),
        (10, 5, "debit", 1_180),
    ]
    assert s.lines[1].details.payee == "ASHA VE"
    assert s.lines[1].details.note == "Rent"


def test_newest_first_gives_the_same_order():
    lines = parse_statement([sample(newest_first=True).rows()]).lines
    assert [x.day.day for x in lines] == [1, 2, 2, 5]
    assert [x.balance_paise for x in lines] == [75_000, 575_050, 573_050, 571_870]


def test_newest_first_within_a_single_day():
    b = Builder([("01/12/2026", upi("1" * 12), -100), ("01/12/2026", upi("2" * 12), -300)])
    b.newest_first = True
    assert [x.amount_paise for x in parse_statement([b.rows()]).lines] == [100, 300]


def test_overdrawn_balance():
    def overdrawn(rows):
        rows[FIRST_LINE][5] = "5.00DR"
        rows[-3][5] = "5.00DR"

    b = Builder([("01/12/2026", upi("1" * 12), -1_500)], opening=1_000, tamper=[overdrawn])
    s = parse_statement([b.rows()])
    assert s.lines[0].balance_paise == s.closing_paise == -500


def test_made_before_the_period_ends():
    s = parse_statement([sample(end="31-12-2026", made_on="06-12-2026").rows()])
    assert s.period_end == date(2026, 12, 6)
    assert s.last_day_partial


def test_no_transactions():
    assert parse_statement([Builder([]).rows()]).lines == ()


def put(row, col, value):
    return lambda rows: rows[row].__setitem__(col, value)


BAD = [
    ("bad_date", 8, put(FIRST_LINE + 1, 0, "31/02/2026")),
    ("bad_date", 8, put(FIRST_LINE + 1, 0, None)),
    ("date_outside_period", 8, put(FIRST_LINE + 1, 0, "11/12/2026")),
    ("bad_amount", 7, put(FIRST_LINE, 3, "abc")),
    ("bad_amount", 7, put(FIRST_LINE, 4, "1.00")),  # both debit and credit
    ("bad_amount", 7, put(FIRST_LINE, 3, "0.00")),
    ("bad_balance", 7, put(FIRST_LINE, 5, None)),
    ("balance_chain", 8, put(FIRST_LINE + 1, 5, "1.00")),
    ("balance_chain", 8, lambda rows: rows.pop(FIRST_LINE + 1) and None),  # a missing line
    ("unexpected_row", 10, lambda rows: rows.insert(FIRST_LINE + 2, [None] * 6)),  # hidden lines
    ("debit_count_differs", None, put(-3, 1, "4")),
    ("credit_total_differs", None, put(-3, 4, "1.00")),
    ("closing_differs", None, put(-3, 5, "1.00CR")),
    ("summary_debit_total", 14, put(-3, 3, "?")),
    ("no_table", None, put(FIRST_LINE - 1, 4, "Deposits")),
    ("missing_account_number", None, put(3, 1, None)),
    ("bad_period", None, put(4, 0, "Statement From  :  soon")),
]


@pytest.mark.parametrize(
    ("code", "row", "tamper"), BAD, ids=[f"{b[0]}-{i}" for i, b in enumerate(BAD)]
)
def test_rejected(code, row, tamper):
    with pytest.raises(StatementError) as e:
        parse_statement([sample(tamper=[tamper]).rows()])
    assert (e.value.code, e.value.row) == (code, row)


def test_wrong_password_and_wrong_type():
    with pytest.raises(FileError) as e:
        load_sheets(sample().xlsx(), lambda: "nope")
    assert e.value.code == "wrong_password"
    with pytest.raises(FileError) as e:
        load_sheets(b"Date,Details\n", lambda: "")
    assert e.value.code == "unsupported_type"


def test_shape_hides_lengths():
    assert shape(" ATM CHG\n ROHIT 1234 X9z") == "ATM CHG x 9 x"


# --- the command ---


@pytest.fixture
def run(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("INIT_CWD", raising=False)

    def _run(data: bytes, *args: str, password: str = PASSWORD):
        file = tmp_path / "s.xlsx"
        file.write_bytes(data)
        monkeypatch.setattr("sys.stdin", io.StringIO(password + "\n"))
        monkeypatch.setattr(cli, "_prompt", lambda: password)
        code = cli.main([str(file), *args])
        return code, capsys.readouterr()

    return _run


def test_json_output(run):
    code, out = run(sample().xlsx(), "--json")
    data = json.loads(out.out)
    assert code == 0 and data["ok"] and len(data["lines"]) == 4
    assert data["lines"][0] == {
        "row": 7,
        "date": "2026-12-01",
        "direction": "debit",
        "amountPaise": 25_000,
        "balancePaise": 75_000,
        "method": "upi",
        "refNo": "612345678901",
        "payee": "ROHIT K",
        "upiId": "rohit.k123",
        "note": None,
        "kind": None,
        "recognised": True,
    }
    # Only the last 4 digits of the account, never the raw text or the owner's details.
    for secret in ("00000012345", "Asha", "asha@", "4897691162095", "EXAMPLEPUR"):
        assert secret not in out.out


def test_json_errors(run):
    code, out = run(sample().xlsx(), "--json", password="nope")
    assert code == 1
    assert json.loads(out.out) == {"ok": False, "error": "wrong_password", "row": None}
    broken = sample(tamper=[put(FIRST_LINE, 5, "1.00")]).xlsx()
    assert json.loads(run(broken, "--json")[1].out) == {
        "ok": False,
        "error": "balance_chain",
        "row": 7,
    }


SECRETS = ("ROHIT", "ASHA", "ohit", "Asha", "6123456789", "12345", "250.00", "ODD", "99887766")


def test_check_output_is_safe_to_paste(run):
    code, out = run(sample().xlsx())
    assert code == 0
    assert "lines: 4" in out.out
    assert "  3 upi\n  1 other\n" in out.out
    assert "1 x debit  other      x x 9 x" in out.out
    broken = sample(tamper=[put(FIRST_LINE, 5, "ROHIT")]).xlsx()
    code, bad = run(broken)
    assert code == 1
    assert "bad_balance at row 7" in bad.err
    assert "WDL TFR" in bad.err
    for text in (out.out, out.err, bad.out, bad.err):
        for secret in SECRETS:
            assert secret not in text
