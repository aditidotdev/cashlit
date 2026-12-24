# Design decisions

One entry per non-obvious choice: what we decided, why, and what we gave up. Newest at the bottom.

---

## D-001 · Telegram bot with long polling, not webhooks (Stage 0)

**Decision:** The bot pulls updates from Telegram (long polling).
**Why:** Webhooks need a public HTTPS URL, which breaks the "no inbound public ports" rule. With polling, the only connection is outbound to Telegram.
**Trade-off:** Slightly higher latency and one always-open connection. Irrelevant for one user.

## D-002 · Backend API separate from the bot (Stage 0)

**Decision:** The bot never touches the database; it calls the API over HTTP with a shared bearer token.
**Why:** The future dashboard (Telegram Mini App) and any other interface reuse the same API and business logic. The token is defence in depth even on localhost, and will be required anyway once the dashboard reaches the API over Tailscale.
**Trade-off:** One more process and a network hop.

## D-003 · Monorepo with npm workspaces; repo root is `cashlit/` (Stage 0)

**Decision:** `apps/bot`, `apps/api`, `packages/shared` as npm workspaces; Python in `services/parser` as a separate `uv` project. The repo lives in the project folder (`cashlit/`).
**Why:** npm workspaces are built into Node, so no extra tool. Keeping the repo in the existing folder means `CLAUDE.md` always applies.
**Trade-off:** No task caching like Turborepo/Nx; not needed at this size.

## D-004 · TypeScript run directly with `tsx`, no build step (Stage 0)

**Decision:** Workspace packages export their `.ts` sources; `tsx` runs them; `tsc --noEmit` only type-checks.
**Why:** Simplest possible setup for a single-machine personal app; no dist folders to keep in sync.
**Trade-off:** Slightly slower start-up. Revisit if the mini PC is slow.

## D-005 · Fastify + Drizzle ORM + Postgres (Stage 0)

**Decision:** Fastify for the API, Drizzle for typed queries, migrations committed as plain SQL and applied by a small migration script.
**Why:** Fastify is fast and has a built-in logger hook for pino. Drizzle stays close to SQL (important for money queries) and the generated SQL is reviewable in Git.
**Trade-off:** Less "magic" than Prisma; more SQL to write by hand. That is intended.

## D-006 · Postgres and Redis bound to 127.0.0.1 only (Stage 0)

**Decision:** Docker Compose publishes ports as `127.0.0.1:PORT:PORT`.
**Why:** Docker writes its own iptables rules and **bypasses ufw**, so a plain `5432:5432` would expose Postgres on every interface even with the firewall on. Binding to localhost is the real control.
**Trade-off:** Other machines can't reach the database directly; nothing should.

## D-007 · One set of redaction rules in config, shared by TypeScript and Python (Stage 0)

**Decision:** `config/redaction.yaml` lists sensitive key names and value patterns (UPI IDs, account numbers, phone numbers, emails, PAN, Aadhaar-like numbers, bot tokens). Both the TS logger (pino) and Python logging load it. A shared case file, `config/redaction.cases.yaml`, is run by both test suites.
**Why:** "Logs never contain raw SMS text, account numbers, UPI IDs or names" must hold in both languages. One rule file plus shared tests prevents the two implementations drifting apart.
**Trade-off:** Regex redaction can over-redact (e.g. long order IDs). Over-redacting logs is the safe failure.

## D-008 · Bot answers one Telegram user ID, silently (Stage 0)

**Decision:** The first middleware drops every update not from `ALLOWED_TELEGRAM_USER_ID` in a private chat. No reply is sent; the log records only a truncated SHA-256 of the sender ID.
**Why:** It is the first security control. Replying ("not authorised") would confirm the bot is alive; logging the raw ID or name would put a stranger's personal data in logs.
**Trade-off:** A legitimate second user (none planned) would need a config change.

## D-009 · Disk encryption deferred to the mini PC (Stage 0)

**Decision:** The laptop's Linux partitions are not encrypted (ext4, dual boot with Windows). Re-installing with LUKS is postponed; full-disk encryption is required on the always-on mini PC.
**Why:** In-place encryption isn't practical, and a reinstall costs about half a day before any code exists.
**Accepted risk:** If the laptop is lost or stolen, anything in Postgres or `.env` is readable. **Mitigation:** no real bank SMS, statements or account numbers on the laptop until the mini PC exists; sensitive fields will be encrypted in code from Stage 1. **Resolved 12 Dec 2026:** manual entries (amount, category, payment method, short note) are acceptable on the laptop, on condition that the free-text `note` field is encrypted in code (application-level encryption, key only in `.env`) from Stage 1. Bank SMS, statements and account numbers still wait for the mini PC. **Amended 13 Dec 2026:** statements are now allowed, see D-027.

## D-010 · Node 24 LTS (Stage 0)

**Decision:** Pin Node 24 in `.nvmrc`; code stays compatible with Node ≥ 20.12 until the switch.
**Why:** Node 20 reached end-of-life in April 2026 and gets no more security fixes.

## D-011 · Vitest 4 while on Node 20 (Stage 0)

**Decision:** Use Vitest 4 instead of the latest Vitest 5.
**Why:** Vitest 5 needs Node ≥ 22, and its bundler needs Node ≥ 20.19. The laptop had Node 20.14 when Stage 0 was built. Vitest 4 runs on Node 24, so nothing blocks the upgrade.
**Next:** After switching to Node 24, `npm install` normally (no `--legacy-peer-deps`); optionally move to Vitest 5.

## D-012 · Redaction runs after serialization for req/res/err (Stage 0)

**Decision:** The logger redacts message strings in a pino hook, plain objects in `formatters.log`, and `req`/`res`/`err` through minimal serializers whose output is redacted.
**Why:** Redacting before serialization turned Fastify's request objects into `{}` (the first version did this). Minimal serializers also mean headers are never logged. Also, pino doesn't run `formatters.bindings` on `child()` loggers, so a field like `payee` bound to a child logged in clear text. `child()` is now wrapped to redact its bindings. The test suite caught this on its first run under Node 24.

## D-013 · Longer connection-attempt timeout for outbound calls (Stage 0)

**Decision:** The bot and setup scripts call `configureOutboundNetwork()`, which raises Node's per-address connection attempt timeout from 250 ms to 2 s.
**Why:** On the home network IPv6 has no route, and the IPv4 handshake to `api.telegram.org` sometimes takes over 250 ms. Node's "happy eyeballs" then gave up with `ETIMEDOUT` on about 1 in 12 requests (23/25 succeeded vs 25/25 with the fix). Forcing `ipv4first` alone did not help.
**Trade-off:** If an address is truly dead, failover to the next one takes up to 2 s instead of 250 ms. Irrelevant for a polling bot.

## D-014 · Fatal errors go through the redacting logger (Stage 0)

**Decision:** The bot catches startup errors and registers `uncaughtException`/`unhandledRejection` handlers that log through the redacting logger; `whoami` prints redacted messages.
**Why:** The first real run crashed with an uncaught grammY error, which Node printed raw, **including the bot token** (grammY puts it in the request URL). The token had to be revoked. Shared redaction tests now include that exact URL shape.

## D-015 · Project renamed to Cashlit (Stage 0)

**Decision:** The project was renamed from "Paisa Buddy" (folder `money_tracker/`) to **Cashlit**: npm scope `@cashlit/*`, Python package `cashlit_parser`, compose project and Postgres database `cashlit`.
**Why:** Owner's choice of product name. Done right after Stage 0 while the rename was cheap; the database held only the Stage 0 `schema_version` row, so it was recreated rather than migrated. Older commits keep the old names.

## D-016 · Field encryption: AES-256-GCM with the column bound in (Stage 1)

**Decision:** Free text that names people or describes spending (transaction notes, payee names, the export email) is encrypted in code before it reaches Postgres (`apps/api/src/crypto.ts`). Each value is stored as `v1.<iv>.<tag>.<ciphertext>` (base64url): AES-256-GCM, a random 12-byte IV per value, and a "purpose" such as `transactions.note` bound in as additional authenticated data. The key (`DATA_ENCRYPTION_KEY`) lives only in `.env` on the server.
**Why:** D-009 allowed manual entries on the unencrypted laptop only if the note is encrypted in code. GCM detects any tampering. Binding the purpose means a ciphertext copied into another column (e.g. a note pasted over a payee name) fails to decrypt instead of showing the wrong data. The `v1` prefix allows key rotation later without re-encrypting everything at once.
**What it does not protect:** amounts, dates, categories and methods stay readable, because SQL has to sum and group them. On a stolen laptop the key sits on the same disk as the data, so field encryption mainly protects against leaked database dumps or backups, database-only access and logs. Full-disk encryption on the mini PC is still required.
**Trade-off:** You can't search or sort notes in SQL. If the key is lost, the encrypted fields are gone, so keep a copy of the key in a password manager.

## D-017 · Payees found through a keyed blind index (Stage 1)

**Decision:** Payee names are encrypted like notes. To find "the same payee" without decrypting every row, each payee also stores `name_hash`: HMAC-SHA256 of the normalised name (NFKC, trimmed, lower-case, single spaces) under a separate `BLIND_INDEX_KEY`, with a domain prefix (`payee_name:v1:`).
**Why:** Payee memory (Stage 3) needs an exact-match lookup. A plain SHA-256 of a short name like "papa" can be reversed by guessing; a keyed HMAC can't be computed without the key. A separate key means leaking the index key doesn't reveal the data key, and the reverse.
**Trade-off:** Only exact matches after normalisation ("Papa" = "papa ", but "Papa ji" ≠ "papa"). Fuzzy matching would need decryption in code, which is fine at single-user scale if ever needed.

## D-018 · Database triggers block hard deletes; the audit log is append-only (Stage 1)

**Decision:** Migration `0003_append_only_guards` adds `BEFORE DELETE` triggers on `transactions`, `payees`, `categories` and `accounts`, and a `BEFORE UPDATE OR DELETE` trigger on `audit_log`. Each raises `restrict_violation`. `TRUNCATE` is still allowed, used only by the laptop-only purge script and by tests on the `*_test` database.
**Why:** "Never hard-delete financial records" was only a code convention. Now a bug, a careless `psql` session or a future interface can't silently delete history or rewrite the audit trail. The database refuses, loudly. Categories and accounts removed from config are archived (`archived_at`) for the same reason, since old transactions still point at them.
**Trade-off:** Fixing a genuinely wrong row means a soft delete plus a new row, never an edit of history. A real wipe needs TRUNCATE (or dropping the triggers) on purpose.

## D-019 · Reference data synced from config at API start-up; separate test database (Stage 1)

**Decision:** At start-up the API loads `config/*.yaml` and upserts categories and accounts by slug in one transaction. It touches only rows that changed, archives slugs that are gone, and restores ones that come back. Integration tests use a separate `cashlit_test` database (`TEST_DATABASE_URL`); the test helper refuses any database whose name doesn't end in `_test`, and integration test files run one at a time.
**Why:** Config is the single source of truth for categories ("rules live in config, not code"), and a slug keeps its id across renames, so old transactions and Telegram buttons stay valid. A separate test database means tests that truncate tables can never touch the real ledger.
**Trade-off:** A bad config file stops the API at start-up. That's intended: it fails with a message naming the file and field.

## D-020 · Ledger write rules: one DB transaction per change, kind-checked categories (Stage 1)

**Decision:** All ledger writes go through `apps/api/src/ledger/repo.ts`. Each create, edit, undo and restore locks the row, makes the change and writes exactly one `audit_log` row in the **same database transaction**, so a change without its audit entry can't exist. A patch that changes nothing writes nothing.

- A category's kind must match the direction (expense for money out, income for money in). Flipping in/out clears a category that no longer fits, and marks the entry unconfirmed.
- An entry is "confirmed" once it has a category.
- `/delete_all` stamps every row with one `deleted_batch` id, so its undo restores exactly that batch and leaves entries you undid earlier alone.
- Summaries roll sub-categories up to their top-level category and keep "uncategorised" as its own line.
- Money is parsed and formatted with string and `BigInt` maths only. Period bounds are computed in the display time zone and queried as UTC.

**Why:** The audit trail must be complete to be trusted, and a category like "Salary" on money going out would quietly corrupt totals. Repo-level checks repeat the API's validation on purpose: the database layer is the last line of defence when a second interface (the dashboard) arrives.
**Trade-off:** Validation happens in two places (API and repo). The API's job is friendly error messages; the repo's is correctness.

## D-021 · Quick-log parser: rule-based TypeScript inside the API, kept after LLMs arrive (Stage 1)

**Decision:** `apps/api/src/ledger/quicklog.ts` turns messages like "250 chai", "120 auto cash" and "got 5000 from papa" into structured fields, using only the word lists in `config/quicklog.yaml`:

- **Amount:** exactly one; `₹`, `rs`, `1.5k` and `250/-` are understood. Two amounts are an error, not a guess.
- **Direction:** money in for a credit word, a `+` sign or "from <payee>".
- **Payee:** up to 3 words after `to` or `from`.
- **Method, date and category:** a payment-method word sets the method, `yesterday` or `kal` sets the date, and the first keyword whose category fits the direction sets the category.
- **Note:** whatever words are left.

It runs in the API, not the bot and not the Python service. Its test cases live in `apps/api/test/quicklog.cases.yaml` (40 cases).

**Why:**

- **In the API:** every interface (bot now, dashboard later) gets the same parsing.
- **TypeScript, not Python:** Stage 1 needs no extra process. Python is kept for raw bank SMS and email parsing from Stage 2.
- **Rule-based:** it's instant, free and private. Even after the local LLM arrives (Stage 3), the rules go first and the LLM handles only what they can't.
- **Ambiguity is an error:** "2 samosa 40" is rejected rather than guessed, because a wrong amount is worse than asking again.

**Trade-off:** Phrasing outside the word lists isn't understood ("75 bucks"), and numbers inside notes ("250 chai for 2") count as a second amount. Adding words to config fixes the first; the second needs rephrasing.

## D-022 · API errors are fixed codes that never echo input; unexpected errors log no message (Stage 1)

**Decision:** Every API error is a small fixed JSON body:

- `400 {error: "invalid", field}` for bad input (the field name only, never its value)
- `422 {error: "unparseable", reason}` for quick-log text the parser can't read
- `404 not_found`, `409 deleted` (editing an undone entry), `400 bad_request` (malformed JSON), `500 internal`

For unexpected errors the log gets only the error type, the Postgres error code, the constraint name and the stack frames, **not the message**. Request bodies are never logged.

Input is validated with zod in the routes (limits from `config/ledger.yaml`; unknown keys rejected), and again in the repository (D-020). Writes accept an optional `x-cashlit-actor: bot | dashboard` header, recorded in the audit log (default `api`).

**Why:** Notes and payee names are the most private things the API handles. Fastify's default parse errors can quote the request body, and drizzle's query errors include the query parameters in their message, so either could have put a note or a payee hash into a response or a log. A fixed error vocabulary is also easier for the bot to turn into friendly messages.

**Trade-off:** Debugging a 500 needs the code, constraint and stack instead of the full message. That has been enough so far, and reproducing on the test database gives the rest.

## D-023 · Bot design: dumb client, Telegram message id as the idempotency key, in-memory edit state (Stage 1)

**Decision:** The bot holds no business logic:

- **Quick log:** it sends the raw text to `POST /v1/quick-log` with `clientRef = tg:<chat id>:<message id>`.
- **Typed edit values:** a new amount or date goes to the API as `amountText` or `dateText` and is parsed there, with the same money and IST date code as quick log.
- **Buttons:** they carry short codes (`u:<id>`, `cs:<id>:<category>`, …) under Telegram's 64-byte limit, and are decoded strictly. Anything malformed gets a "no longer valid" toast.
- **Waiting for a typed value:** one in-memory slot with a 5-minute expiry; `/cancel` clears it.
- **Message format:** plain text only (no Markdown or HTML).

**Why:**

- **Idempotency key:** Telegram can deliver the same update twice if the bot dies mid-handling. Its message id is a natural key: the API returns the existing entry instead of saving a duplicate, and the bot simply replies again.
- **Parsing in the API:** the dashboard will need the same parsing, and two copies would drift apart.
- **Edit state in memory:** losing it on restart is harmless (the next message is just a new quick log), so Redis isn't needed yet.
- **Plain text:** nothing the user types can be misread as formatting or break a message.

**Trade-off:** The payment-method buttons are listed in the bot (`messages.ts`) while the allowed methods live in `config/ledger.yaml`. The API rejects anything not in config, so a mismatch shows up as a clear error, not bad data.

## D-024 · /delete_all hides with undo; the only real delete is a laptop script (Stage 1)

**Decision:** `/delete_all` soft-deletes every active entry under one `deleted_batch` id and offers Undo, which restores only that batch (entries undone earlier stay undone). Safeguards:

- The bot shows the count first; the confirmation button stops working 5 minutes after it was shown.
- The API refuses `POST /v1/delete-all` without the body `{confirm: "DELETE ALL"}`.

A permanent wipe is `npm run db:purge`, a laptop-only script: it shows row counts, needs a real terminal, and asks you to type the database name. It TRUNCATEs transactions, payees, audit_log and user_settings and keeps categories and accounts.

**Why:** "Never hard-delete financial records" protects against mistakes, so the chat command must be reversible. But the owner also needs a way to truly erase test data or start over, and that should take deliberate effort on the machine itself, not a tap on a phone that might be unlocked in someone else's hand. TRUNCATE works because the guard triggers block DELETE only (D-018).

**Trade-off:** After `/delete_all` the rows still exist in the database (hidden). Use `db:purge` when they must really go.

## D-025 · /export emails a plain CSV through the owner's own Gmail (Stage 1)

**Decision:** `/export` asks once for an address, stores it encrypted (`user_settings`, AES-GCM like notes), and shows it masked (`r***@gmail.com`) from then on. The user's message with the address is deleted from the chat. Pressing Send builds the CSV in memory and sends it with nodemailer to `smtp.gmail.com:465` (TLS), logging in with a Gmail app password from `.env` (`SMTP_USER`, `SMTP_APP_PASSWORD`). Without them, `/export` explains how to set it up.

The CSV: one row per active entry, IST times, rupees with two decimals, parent category, payee and note; RFC 4180 quoting; a UTF-8 BOM for Excel; cells starting with `= + - @` get a leading `'` so spreadsheets don't run them as formulas. The email subject and body carry no amounts. The attachment is **not** password-protected (owner's choice). `npm run export:local` writes the same file to `data/exports/` (0600) without email.

**Why:** Telegram keeps every bot message on its servers, so the file must not go through the chat. Gmail SMTP from the owner's own account adds no new service and works without a public address (outbound only). A zip password would need a second secret to manage and standard zip encryption is weak anyway, so it added effort without much protection.

**Trade-off:** The export sits in Gmail in plain text until deleted (accepted risk 4 in the threat model). The app password can send mail as the owner, so it lives only in `.env` and should be revoked if the laptop is lost.

## D-026 · Stage 2 split: statements now (2A), live sources later (2B) (Stage 2)

**Decision:** Stage 2A is statement import, reconciliation, the review queue and source health. Stage 2B is everything that needs the phone or bank alerts: forwarder, webhook, SMS, Google Pay and email parsers, the quick-log nudge. Stage 3 may start once 2A's "Done when" list passes.
**Why:** No SBI SMS or email alerts are arriving, so there is nothing to parse yet. The weekly statement is the source of truth in the plan anyway, and it catches every debit.
**Trade-off:** Until 2B, a payment that wasn't logged by hand appears only at the next import, up to a week late.

## D-027 · Real statements allowed on the laptop, with safeguards (Stage 2, amends D-009)

**Decision:** Real bank statements may be imported on the laptop before the mini PC exists, on these conditions: the file is deleted after a successful import; payees, notes and balances are encrypted in code; only the last 4 digits of the account number leave the parser; files never go through Telegram.
**Why:** Stage 2A can't be checked against real life without real statements, and the mini PC has no date.
**Accepted risk:** On a stolen laptop, amounts, dates, categories and reference numbers are readable in Postgres, and the encryption key is on the same disk. Deleting a file from an SSD doesn't guarantee it is erased. Full-disk encryption is still required on the mini PC. Bank SMS and full account numbers are still not stored.

## D-028 · Learn the statement format from a masked layout (Stage 2)

**Decision:** `npm run statement:inspect -- <file>` detects the format from the file's bytes and prints its layout with letters as `x`, digits as `9`, and only a fixed list of column titles and bank terms readable. The parser is written from that output and tested on made-up statements. The libraries for reading every format sit in a separate `inspect` dependency group; the parser will depend only on the one it needs.
**Why:** The exact SBI format isn't documented and was unknown when Stage 2 started. Masking means a real statement never has to be shown to anyone, including an AI assistant, or turned into a test fixture.
**Trade-off:** Lengths stay visible (a 5-letter name, a 6-digit amount). Odd descriptions can only be diagnosed by shape.

## D-029 · Statement parser: a Python command that rejects anything it can't prove (Stage 2)

**Decision:** The SBI `.xlsx` parser is a command (`python -m cashlit_parser.statement FILE --json`), not a service. It takes the file password on stdin and prints fields as JSON. It accepts a file only if every row parses, each balance follows from the one before, and the counts, totals and closing balance equal the bank's own summary block. Otherwise it returns a fixed code and a row number. Rows are found by their titles, which live in `config/statement.yaml`.

Raw Details text never leaves the process. UPI texts become reference, payee, UPI ID and remark. NEFT texts and transfers to or from another account give the payee, and cash withdrawals and card charges are marked as such. Any other text goes on as a cleaned note (numbers of 6 or more digits removed), so no line is ever dropped.

`npm run statement:check -- <file>` runs the same parser and prints only counts and masked text shapes.
**Why:** A weekly command doesn't justify another running process and port. A missed or misread row is worse than a rejected file, and the bank's running balance and totals make a misread amount nearly impossible to miss. This replaces nothing in D-021: raw bank text is still parsed in Python.
**Trade-off:** If the bank changes its layout, imports stop until the config or parser is updated. The bank also cuts payees to about 8 characters and UPI IDs to 10, so a payee name from a statement may stand for more than one person.

## D-030 · Statement tables: every bank line kept once, the database enforces it (Stage 2)

**Decision:** Migration `0004` adds `statement_imports` (which days each file covered), `statement_lines` (each bank line once, linked to the one ledger entry it stands for), `review_items` (questions for the owner) and `notifications`. The rules that prevent double counting are constraints, not just code:

- `line_key` is unique, so a line can't be stored twice.
- `transaction_id` on a line is unique, so one entry can't stand for two bank lines.
- A line is either linked to an entry or `held` while a question is open, never both and never neither.
- One open question per entry and per line, and only answers that fit the question.
- `dedupe_key` on notifications is unique, so a reminder can't be queued twice.

Migration `0005` blocks hard deletes on the first three, as in D-018. Balances, the account's last 4 digits and a held line's payee and note are encrypted; amounts, dates and reference numbers are not, because matching needs them in SQL. A held line keeps its details only until the question is answered.

**Why:** Statement lines are separate from ledger entries because they are two different claims: what the bank says and what the owner logged. Keeping both is what makes a difference between them visible.
**Trade-off:** More tables than adding a few columns to `transactions`, and matched amounts are stored twice.

## D-031 · Transfers are a category kind, not a third direction (Stage 2)

**Decision:** Besides `expense` and `income`, a category can be of kind `transfer` ("Cash withdrawal", "Own account"). It fits money in and money out. Summaries leave transfers out of spent and received and report them as one separate "moved" total.
**Why:** The statement brings in cash withdrawals. Counting one as spending and then counting the cash expenses logged by hand would count the same money twice. Direction stays a plain fact from the bank (money left or entered the account); whether it was spending is a judgement, so it belongs in the category, where one tap can change it.
**Trade-off:** A transfer between two own accounts is one entry per account, not a linked pair. Only one bank account is tracked, so nothing needs the link yet. Cash withdrawn but never logged shows up nowhere as spending.

## D-032 · Reconciliation: match cautiously, ask when unsure, all or nothing (Stage 2)

**Decision:** `apps/api/src/reconcile/` imports a parsed statement in one database transaction:

- **Check:** the balance chain is verified again in the API, the account's last 4 digits must match earlier files, and a file that overlaps an earlier one must agree with it on every fully covered day.
- **Identify:** a line's key is a keyed hash of account, day, direction, amount, balance after it and a counter for identical lines. The bank's text is not part of it.
- **Match** against entries with the same direction and amount: first the same reference number, then the same day, then the nearest days (as many pairs as possible, then the smallest total distance). Up to 1 day apart links silently; 2 to 3 days apart is held and asked about. Thresholds are in `config/reconcile.yaml`.
- **Add** the rest as new entries. Lines from before the first hand-logged entry are marked as history and never asked about.
- **Ask** about entries the bank doesn't show, once their day and the 3 days after it are covered. "Keep" is never asked again.
- **Preview** runs the same code and rolls back, so it can't differ from the import.

A linked entry keeps the owner's category, note, payee and time; the bank fills only gaps. Its amount, direction and account can no longer be edited (`409 reconciled`).

Payees from a statement are identified by bank name plus UPI ID and never merged with typed payees.

**Why:** Both possible mistakes are bad. A wrong link hides a payment, a missed link counts it twice. So only strong evidence links silently, and the total counts a held line once until it's answered. Same-day pairs go first because daily equal payments (tea, bus) would otherwise shift by a day to squeeze in one more pair. The bank cuts names to about 8 characters, so "ROHIT K" alone can't identify a person.
**Trade-off:** Two different payments of the same amount a day apart can be linked to each other. Totals stay right, but the bank's payee may land on the wrong one. An import of 650 lines takes about 4 seconds because each entry goes through the normal audited write path; that's fine for a weekly command.

## D-033 · Importing a statement: a laptop command that previews, asks, then deletes the file (Stage 2)

**Decision:** `npm run statement:import -- <file>` is the only way to import. It runs the Python parser, sends the fields to the API as a dry run, shows the result in the terminal, and imports only on "y". After a successful import it deletes the file (`--keep` leaves it). On "n" or any error nothing is saved and the file stays. It refuses to run without a terminal.

- The file password is typed without echo, passed to the parser on stdin, and never stored, logged or put in an argument.
- Payees are shown in that terminal table only. Control characters are stripped from bank text first, so it can't send escape codes to the terminal.
- The API accepts statements at `POST /v1/statements/import` with strict validation and a 1 MB limit on that route only. A refused file gives `422 statement_rejected` with a reason code and row or day; values are never echoed or logged.
- `GET /v1/reconciliation`, `GET /v1/review/next`, `POST /v1/review/:id/resolve` and `GET /v1/sources` serve the bot. The match card carries only the bank's date, direction and amount.
- Changes made by the command are audited as actor `script`.

**Why:** The preview is the last chance to notice a wrong file, and payees are what make it readable, so it has to be on the laptop and not in Telegram. Deleting by default means forgetting leaves nothing behind.
**Trade-off:** Importing needs the laptop and a running API. If the connection drops during the import, the command can't tell whether it was saved; running it again is safe because known lines are ignored.

## D-034 · Review in Telegram, without the bank's names (Stage 2)

**Decision:** `/review` shows one card at a time: open questions first, then entries without a category, oldest first. An answered card turns into the entry itself with its usual Undo and Edit buttons, and the next card comes as a new message. `/status` shows how far the statements reach, missing days, unexplained differences and the number of open questions.

Payees and notes from the bank are never shown in the chat. The API marks a payee as the bank's (`payeeFromBank`), and the bot's API client drops those names, and the notes of every entry that wasn't typed by hand, as soon as a response arrives. Entries from a statement show the date without a time.

**Why:** Telegram stores chats on its servers. Dropping the fields in one place means no screen, present or future, can show them by mistake. Checking only where the entry came from isn't enough: a statement also fills in the payee of matching entries the owner logged without one. Turning the card into the entry makes a wrong tap fixable.
**Trade-off:** A card for a bank line shows only the amount, day and method, so recognising it may need the laptop (the import preview or `npm run export:local`). A note added in the chat to an entry from a statement is saved but not shown there either.

## D-035 · Reminders: the API decides what is due, the bot delivers it (Stage 2)

**Decision:** The bot asks `GET /v1/notifications/due` when it starts and every 5 minutes, sends what it gets, then confirms with `POST /v1/notifications/:id/sent`. The first reminder is "your statements only reach this day", due when the last covered day is `stale_after_days` (15) days ago. Nothing is due during quiet hours (midnight to 09:00 IST). Both settings are in `config/ingestion.yaml`; 0 days turns the reminder off.

Each reminder has a unique key made of its kind and the covered day, so it goes out once. Importing a newer statement changes the day: an unsent reminder is dropped and the count starts again. Reminders carry a date and a number of days, nothing else.

**Why:** Polling keeps the bot a plain API client, with no port of its own and no queue. Confirming after sending means a failure delays a reminder instead of losing it. BullMQ would add a moving part for one check every few minutes; it can come with the Stage 3 jobs.
**Trade-off:** If the bot crashes between sending and confirming, that reminder arrives twice. While the laptop is off nothing is sent; it arrives after the next start outside quiet hours. Days missing in the middle don't trigger a reminder, only `/status` shows them. Before the first import there is no reminder.

## D-036 · Entries are matched again after they change (Stage 2)

**Decision:** Matching with the bank no longer happens only during an import. It also runs right after an entry is logged, edited or restored, and whenever `/review` or `/status` is opened. If an entry logged by hand turns out to be a payment the import had already added, the bank line is linked to the owner's entry and the import's copy is soft-deleted. The owner's entry keeps its note and category; if it has no category, it takes the one chosen on the copy.

Only pairs an import would link without asking are linked: same amount and direction, at most 1 day apart. A pair 1 day apart also needs the entry's day to be fully covered by a statement, because otherwise the entry's own bank line may still be on its way. Entries answered with "separate" or "keep" are never touched, and neither are copies hidden by `/delete_all`.

The check never waits for a running import, and if it fails the saved change stays; the next `/review` or import catches up.

**Why:** The first real import showed the gap. An entry logged a few days late had the wrong date during the import, so its bank line got an entry of its own. Correcting the date afterwards left the payment counted twice, with nothing to notice it.
**Trade-off:** One more query after each change. A note typed on the copy stays on the deleted copy, because it can't be told apart from the bank's own text, which must not reach the chat.

## D-037 · One payment over several categories: parts of an entry, not several entries (Stage 2)

**Decision:** A payment can be split into 2 to 10 parts, each with its own amount, category and label ("500 blinkit 300 food 200 makeup", or `rest` for what is left). It stays **one** entry with the full amount; the parts are rows in `transaction_parts`. Totals by category use the parts, matching with the bank uses the entry.

- **Reading it:** the first number is the total, and the words around each further number name its part. Parts that don't add up are refused with both sums, so the mistake can be found. Two bare numbers ("2 samosa 40") are still refused (D-021), and so is `rest` without a name after it, because "500 blinkit 300 food rest" could be read in two ways.
- **After the import:** an order that was never logged arrives as one entry from the statement. The Split button under Edit and in `/review` splits it, against the bank's amount.
- **In the database:** a deferred trigger refuses any commit where the parts don't add up to the entry, there is only one, the entry also has a category, or it is money in. Replaced parts are soft-deleted, and the audit log keeps the parts before and after.
- **Fixed while split:** amount, direction and the single category (`409 split`). Removing the split frees them.
- **Export:** one CSV row per part with the same id, so the amounts still add up.

**Why:** The bank shows one line per payment, and "one entry stands for one bank line" is the constraint that prevents double counting (D-030). With several entries per line, matching would have to guess which entries belong together, and a wrong guess hides or doubles a payment. With parts, reconciliation didn't need a new rule.
**Trade-off:** Two separately logged messages for one order are not joined: log it in one message, or undo one and split the other. Everything that totals by category has to look at the parts. A reply with the two sums is an exception to "errors never echo input" (D-022); the log still gets only the reason.

## D-038 · A smaller category tree, and entries move when a category is removed (Stage 2)

**Decision:** The tree goes from 45 categories to 25. Food is replaced by two top-level categories, Groceries and Eating out / Ordered. Housing is gone, and only Bills, Health, Income and Transfers keep sub-categories. A `moved` map in `config/categories.yaml` names where entries of each removed category go. The start-up sync (D-019) moves them in the same transaction that archives the category, including undone entries and parts of split payments, and writes one audit row per entry with actor `system`. It refuses a move to another kind. Pickers list categories in config order, not by id.
**Why:** Most sub-categories were never used and each one cost an extra tap. Leaving old entries where they were would split totals between Housing and its replacement, and restoring an undone entry would bring back a category that can't be picked. A map in config keeps the rule with the tree, works for the next clean-up too, and does nothing once everything has moved.
**Trade-off:** Totals no longer separate fuel from cabs or rent from other bills; the note still says which it was. Putting a removed category back doesn't move its old entries back, though the audit trail shows where each one was.

## D-039 · Category names and dates are read from the message, still by rules (Stage 2)

**Decision:** The quick-log parser (D-021) also matches the category names in `config/categories.yaml`, in any case, split at `/`, `&` and `,`. A typed name wins over a keyword, and a sub-category over its own parent. Dates are found before the amount, by `apps/api/src/ledger/dates.ts`: numeric dates, month names, weekdays and "2 days ago". Edit → Date uses the same code. A future date is refused.
**Why:** "200 transport" had no category, because only keywords were matched. "250 chai 10/12" was saved as today, which is worse than an error: the entry looks right and is then compared with the wrong days of the bank statement. Reading names from the category file means there is no second list to forget. Finding the date first keeps the 10 in "10 dec" from being a second amount.
**Trade-off:** Some text means two things, and the parser picks one: "10.12" in a message stays an amount, "1/2 kg" stays a quantity, "sun" is a day only after "on" or "last", and "other" always means the category Other. The reply shows the category and date, with Edit below it.

## D-040 · Google Pay screenshots instead of SMS, for now (Stage 2, amends D-026 and D-027)

**Decision:** Stage 2B is now screenshot ingestion. After paying, the owner shares Google Pay's payment screen to the server, which reads it and adds the payment. `screenshot` is a new transaction source. The forwarder and the SMS, notification and email parsers move to Stage 2C, on hold until bank alerts arrive.
**Why:** SBI sends no SMS or email alerts for this account, and Google Pay notifies credits only, so there is nothing to forward. The screenshot has what an SMS would have had (amount, time, payee, UPI transaction ID) plus the note typed in Google Pay ("chai"), which will help Stage 3 pick a category. The UPI transaction ID is the bank's reference number, so the statement line links to the entry without guessing.
**Trade-off:** It takes a tap per payment, so it isn't automatic like SMS. A payment that isn't shared or typed still appears only with the next statement, which stays the source of truth. Every screenshot is booked to the SBI account, even if Google Pay used another bank. D-027's accepted risk now also covers what is read from screenshots.

## D-041 · Reading a screenshot: on this machine, several times, and refuse when unsure (Stage 2)

**Decision:** The API starts a Python command for each image (`python -m cashlit_parser.screenshot`, like D-029), which runs Tesseract and applies the patterns in `config/screenshot.yaml`. The image goes through pipes only and is never written to a file, so there is nothing to delete, not even after a crash. No cloud service sees the image or its text.

- **Amount:** Tesseract doesn't know `₹` and can read it as a digit. The sign is found by its shape (two bars across the full width), cut off, and the number alone is read at three sizes. Two readings must agree and none may differ.
- **UPI transaction ID:** exactly 12 digits, and three of four readings must agree. The date is read twice.
- **Finding the amount:** it is the largest text below the heading. Text above the heading is skipped, because the letter in the profile circle can be larger than the amount.
- **Bills:** the heading is "Pay <biller>" and there can be a fee. If the screen lists a total, it must equal the amount at the top, otherwise the screenshot is refused.
- **Refused, with a code:** anything without a certain amount, UPI transaction ID, direction and date, and any payment not marked as completed. It goes to `ingestion_issues` with the fields that could be read (encrypted), and the bot and `/review` say why. `review_items` couldn't hold it, because those questions are always about an existing entry.
- **Not returned by the parser:** UPI IDs, account digits and the owner's own name. Nothing needs them.

`npm run screenshot:inspect -- <file>` prints the masked layout, as in D-028.

**Why:** A wrong amount is worse than asking again (D-021), and one wrong digit in the ID would make it a different payment. On 900 drawn amounts this read 897 correctly, refused 3 and got none wrong; reading at larger sizes had turned 7,777 into 7,177.
**Trade-off:** About 3 seconds per real screenshot on the laptop. Some readable screenshots are refused. If Google Pay changes its screen, screenshots are refused until the patterns are updated. Those numbers come from made-up screens in common fonts. Of the first four real screenshots, two were refused (a bill and a large profile letter) and none needed a looser check to be accepted; other kinds of payment screens may still need a new pattern.

## D-042 · One route for the phone, with its own token, and no confirmation step (Stage 2)

**Decision:** `POST /v1/ingest/screenshot` takes a raw PNG or JPEG of up to 5 MB. The phone sends it with the HTTP Shortcuts app. `tailscale serve` forwards this one path to the API, which still listens on 127.0.0.1 only.

- **Own token:** `INGEST_TOKEN` opens this route and nothing else, and the API's own token doesn't open it. It is checked before the body is read. Without it in `.env` the route doesn't exist.
- **Answers:** what happened (`saved`, `duplicate`, `review`), never what was read.
- **Added at once:** a readable payment counts immediately, without asking. The bot sends the usual entry message with Undo, Edit and Pick category. Payee and note stay out of the chat (D-034).
- **Once only:** the UPI transaction ID and direction identify the payment, whatever source it came from. An entry that was undone stays undone.
- **Also typed by hand:** both entries are kept and the bot points it out. Linking them silently could hide a second, real payment.
- **Delivery:** the result goes through the `notifications` table and the bot asks for it every 3 seconds. Quiet hours don't apply, because the owner has just done something.

**Why:** A stolen phone token can add false entries, which can be undone, but can't read or change anything. Sending the image through the bot would have been simpler, but Telegram would keep it. A raw body needs no upload library, and the dashboard (Stage 7) can send a file the same way. Plain HTTP is fine inside Tailscale, which encrypts the traffic; an HTTPS certificate would put the laptop's name in public certificate logs.
**Trade-off:** A wrong reading that passes every check counts until it is noticed, at the latest when the statement shows another amount. The laptop has to be on when sharing. Stage 7 needs HTTPS anyway, because Telegram requires it for a Mini App.

## D-043 · Stage 3 is smaller: no LLM, no extra questions, no BullMQ (Stage 3)

**Decision:** Stage 3 builds known merchants, payee memory, the weekly review, filing metrics, budgets with alerts, weekly and monthly reports, and bill reminders. Left out: the local LLM guess, the one-tap question when unsure together with the silent "best guess" under ₹100, the subscription finder, unusual-charge alerts and the monthly "money mistakes". A payment that can't be filed is saved without a category and waits in `/review`; the bot sends no extra question. Scheduled messages use the `notifications` table and the bot's 5-minute check (D-035) instead of BullMQ.
**Why:** The owner chose to measure simple rules before adding a model. Most payments go to the same few payees, and for those an earlier answer is a better guide than a model's guess. The subscription, unusual-charge and mistakes features need more months of history, and the last one fits the agent in Stage 4. The notifications table already survives restarts and has a unique key per message, so a queue would only add a moving part.
**Trade-off:** A first payment to an unknown payee with no note can't be filed, so 70% may not be reached. If two weeks of metrics stay below it, a few missing words in the keyword list come first, then the LLM. Redis runs unused until a stage needs it.

## D-044 · Choosing a category: the note, then the owner's answers, then the merchant's name (Stage 3)

**Decision:** `apps/api/src/categorise/` files entries without a category. The first step that says something wins:

1. **Note:** category names and `category_keywords`, as in a typed message. Saved as confirmed.
2. **Payee memory:** the owner's last 5 answers for the payee, per direction. All equal: that category, confirmed from 3 answers on and unconfirmed before. Different: the payee is mixed and nothing is guessed, not even from its name.
3. **Merchant's name:** the same keywords as whole words in the payee's name or UPI ID. Category names don't count here ("Family Store"), and two categories in one name mean no guess. Always unconfirmed.

On money in, only step 2 applies: the note is the sender's, and a shop's name usually means a refund.

- **When it runs:** at the end of every reconciliation pass (D-036), so after each log, edit, restore, screenshot and import, and before each review card. That covers every source in one place, and one answer also files the payee's other waiting entries.
- **Memory has no table.** It is read from the ledger each time, so an edit, an undo or a moved category corrects it by itself, and there is nothing to prune. Only the last 5 answers count, so it doesn't grow with the ledger.
- **It learns from the owner only.** `category_guesses` keeps one row per guessed entry with its outcome (`open`, `confirmed`, `corrected`). A guess counts as an answer only once the owner has confirmed or corrected it.
- **Once per entry.** An entry is guessed at most once. After that, only the owner changes its category.
- **The keyword list stays small.** Code never adds to it. Local shops are covered by memory.
- **One payee, two names:** the bank writes "SHARMA ST" with a UPI ID, Google Pay "Sharma Store" without one. When both belong to one payment with the same UPI reference, `payees.same_as_id` links them and they share their memory. The same amount and day is not enough.
- **Review:** unconfirmed categories are the last group in `/review`, with Correct, Change, Split and Skip. Entries from before the owner started logging are filed too, but never asked about.
- **Metrics:** `/status` and the weekly report show how many entries that arrived without a category were filed and not corrected. Typed entries that name their category are left out, so they can't make the number look better.

**Why:** The note says what this payment was for, and a payee's name only what they usually sell: Blinkit with the note "makeup" is Personal care. The owner's answers come before the merchant's name, so a correction isn't undone by the next payment. Learning from its own guesses would turn one mistake into a habit.
**Trade-off:** Merchant names are checked by the owner up to three times, because a word can mislead ("Hotel" is often a restaurant). A payee that is mixed stays that way until 5 answers in a row agree. Screenshot names without a UPI ID can stand for two people with the same name; different answers then make them mixed. A typed name isn't linked to the bank's.

## D-045 · Budgets, reports and bills: worked out when due, amounts outside git (Stage 3)

**Decision:** The API works out what is due each time the bot asks (D-035). Each message has a key that makes it go out once: the week, the month, the budget with its month and level, or the bill with its due date. The text's numbers are read when it is sent, not when it became due.

- **Weekly report:** on the last day of the week at 20:00, up to 3 days late. **Monthly report:** on the 1st at 10:00 about the month before, up to 10 days late. Both compare spending with the period before and say how far the bank's data reaches. An empty period sends nothing.
- **Budgets:** monthly amounts per top-level spending category. A warning at 70% used, but only when at least 15 points ahead of the month, and one message when the budget is used up. If both are true at once, only the second is sent. Split payments count by their parts.
- **Bills:** a name, a day, days of notice, and optionally an amount and months. Still sent up to 3 days after the due date. The bot doesn't check whether a bill was paid.
- **Files:** times and thresholds are in `config/reminders.yaml`. Budgets and bills were first in git-ignored YAML files; D-046 moved them into the database, set from the chat.

**Why:** 70% of the food budget on the 12th is worth a message, on the 25th it isn't. Working it out on request needs no scheduler, and a laptop that was off catches up by itself.
**Trade-off:** Budget alerts look at the current month only; a statement imported later changes the monthly report, not an alert. If the bot crashes between sending and reporting, that message is sent again (D-035).

## D-046 · Budgets and bills are set in the chat and stored in the database (Stage 3, amends D-045)

**Decision:** `/budgets` and `/bills` add, change and remove them from Telegram. They live in two tables, `budgets` (one row per top-level spending category) and `bills`, and the alerts and reminders read them from there.

- **Storage:** amounts in paise. Bill names are encrypted like notes. Removing one sets `deleted_at`, every change is in the audit log, and a trigger blocks hard deletes. `db:purge` empties both.
- **The YAML files:** `config/budgets.yaml` and `config/bills.yaml` are read once at API start, only into a table that has never had a row. After that they are ignored, so a removed budget never comes back. The committed examples are gone.
- **Chat flow:** a budget is a category button, then a typed amount ("5k"); 0 removes it. A bill is five steps: name, day, days of notice (buttons), amount (or none), months (toggles). Nothing is saved before the last step, and `/cancel` drops it. Editing changes one field at a time. Removing a bill shows an undo button.
- **Checks:** in the API, as for entries: name up to 40 characters and without 6 digits in a row (an account or card number would end up in the chat), day 1 to 31, notice 0 to 20, amount up to the ledger's limit, months 1 to 12. The bot checks the typed value first only to ask again sooner.
- **Reminder keys:** a bill's key is its id and due date, so renaming it doesn't repeat a reminder, and moving its day gives the new day its own.

**Why:** Editing a file on the laptop and restarting the API is too much friction for something that changes every few months, and the owner is usually on the phone. The database already has soft-delete, audit and encryption; a file would have none of them.
**Trade-off:** Bill names and amounts are sent to Telegram when listed, as in the reminders (T8, T26). The YAML import is one-way: changing the file later does nothing, which the README says.

## D-047 · More than one person: one bot, one database, every row has a user (Stage 3M)

**Decision:** The owner's brother uses the same bot, API and database. A `users` table holds each person's Telegram ID, a short label ("me", "brother") and the hash of their phone token. Every financial table (13 of them) has a `user_id`, and every query filters on it.

- **Who a request is for:** the bot sends `X-Cashlit-User: <Telegram ID>` with the internal token; the API looks the ID up and answers 403 for an unknown or turned-off user. The phone's route has no such header: each user has their own token, stored as a sha256 hash, and the token is the user. `INGEST_TOKEN` in `.env` is gone; `npm run users -- token LABEL` makes one.
- **No query without a user:** the API sets the user once per request (AsyncLocalStorage, in a `preHandler` hook). Each module gets a `UserScope` and calls it in every query; called outside a request, it throws instead of reading everyone's rows. The bot does the same per update and per user's reminder check, and its API client refuses to send without one.
- **The database checks too:** composite foreign keys (`(transaction_id, user_id)` → `transactions(id, user_id)`, and the same for payees, statement imports and lines) mean a part, guess, bank line or question can only point at its own user's rows. Unique keys are per user: payee name hash, message key, bank line key, notification key, budget per category, settings.
- **Shared:** categories, accounts and config. `sbi_savings` means each person's own SBI account. Category moves at start-up cover everyone. `budgets.yaml` and `bills.yaml` seed only the oldest user (the owner).
- **Migration 0014:** existing data gets a user row with a fixed id and the label `owner`, with no Telegram ID until `npm run users -- claim owner <ID>`. The column is added with that id as its default, which is dropped at once, so no trigger fires and new rows must say whose they are. A fresh database gets no such user.
- **Locks:** reconciling is locked per user, so the brother's import doesn't hold up the owner's chat.
- **Same keys:** both use the same encryption keys. The owner, as the server's admin, could read the brother's data; the brother should be told before starting.

**Why:** A second copy (second bot, database and API) would separate data perfectly but doubles everything to run, update and back up, and stops at two people. One UPI payment between the brothers shows why scoping matters: it has the same UTR in both ledgers, and the old dedupe on `ref_no` would have merged them into one entry. The scope getter makes forgetting the user a crash, not a leak; the foreign keys catch the links code could get wrong.
**Trade-off:** Postgres row-level security was planned as a third layer but is left for Stage 8: the Docker Postgres user is a superuser, which RLS doesn't apply to, so it needs a separate database role and a transaction per request. `db:purge` still empties everyone's data (TRUNCATE can't pick rows); it says so. Per-user encryption keys were not chosen (owner's call).
