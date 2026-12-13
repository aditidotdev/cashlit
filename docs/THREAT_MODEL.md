# Threat model

Version 3 · Stage 2A (in progress) · 13 Dec 2026. Review at the end of every stage and in full in Stage 8.

## What we protect

| Data                                                                          | Sensitivity                                     | Stage |
| ----------------------------------------------------------------------------- | ----------------------------------------------- | ----- |
| Bot token, API token, DB and Redis passwords, log hash key                    | Critical: full control of the bot or data       | 0     |
| Owner's Telegram user ID                                                      | Medium: identifies the owner                    | 0     |
| Transactions: amount, time, category, payee, payment method, reference number | High: reveals habits, income, location patterns | 1–2   |
| Bank alert content: masked account number, balance, UPI IDs                   | High                                            | 2     |
| Bank statements and CAS files                                                 | Critical: full financial history                | 2, 6  |
| Goals, plans, holdings, risk profile                                          | High                                            | 5–6   |
| LLM prompts and answers                                                       | High if not anonymised                          | 3–4   |

## Where it lives and who can see it

| Place                                       | What                                                             | Who could see it                                     |
| ------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------- |
| Laptop: Postgres and Redis (Docker volumes) | All app data                                                     | Anyone with the laptop or with code running on it    |
| Laptop: `.env` (chmod 600, git-ignored)     | All secrets                                                      | Same as above                                        |
| Laptop: log output                          | Redacted events only                                             | Same as above                                        |
| Telegram's servers                          | Every bot chat message                                           | Telegram; anyone who takes over the Telegram account |
| Git repo (local, maybe GitHub later)        | Code, config, fake samples only                                  | Anyone with repo access                              |
| Phone: forwarder app (Stage 2)              | Bank SMS, Google Pay notifications                               | Phone apps with notification or SMS access           |
| Cloud LLM provider (Stage 4)                | Anonymised monthly flows and ratios only                         | The provider                                         |
| Ollama (Stage 3)                            | Raw text, kept on the laptop                                     | Nobody outside the laptop                            |
| Gmail (owner's account, Stage 1)            | `/export` CSV files: every entry, notes and payees in plain text | Google; anyone who takes over the Gmail account      |
| Laptop: `data/exports/` (0600, git-ignored) | `npm run export:local` CSV files                                 | Same as the laptop rows above                        |

## Threats and mitigations

| #   | Threat                                                | Mitigation                                                                                                                                                                                                                                          | Status                                 |
| --- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| T1  | A stranger finds the bot and asks it for data         | First middleware drops every update not from the owner's ID in a private chat, silently; joining groups disabled in BotFather; tested                                                                                                               | ✅ Stage 0                             |
| T2  | Bot token or other secret leaks through Git           | `.env` git-ignored from the first commit; `.env.example` has no values; env errors never print values; optional gitleaks hook                                                                                                                       | ✅ Stage 0                             |
| T3  | Database or Redis reachable from the network          | Ports bound to 127.0.0.1 (Docker bypasses ufw); passwords required; ufw default-deny                                                                                                                                                                | ✅ Stage 0                             |
| T4  | API reachable from the network or called without auth | API binds only to localhost or a Tailscale 100.x IP (enforced in code); bearer token on every route except health                                                                                                                                   | ✅ Stage 0                             |
| T5  | Personal data written to logs                         | Config-driven redaction in TS and Python on every message, object and binding; shared tests; stranger IDs stored as keyed hashes                                                                                                                    | ✅ Stage 0                             |
| T6  | Laptop lost or stolen                                 | **Accepted risk until the mini PC (D-009):** no full-disk encryption. Statements allowed with safeguards (D-027): file deleted after import, payees, notes and balances encrypted in code. No bank SMS or full account numbers                      | ⚠️ Accepted                            |
| T7  | Malware on the laptop                                 | OS updates, no untrusted software, secrets only in `.env`                                                                                                                                                                                           | Ongoing                                |
| T8  | Telegram account takeover exposes chat history        | Telegram 2-step verification on; chats carry categories and totals only, details in the dashboard                                                                                                                                                   | 2FA ✅; chat content rule from Stage 1 |
| T9  | Phone forwarder leaks OTPs or personal SMS            | Filter on the device: SBI and Google Pay senders only, drop "OTP", send only needed fields; tested                                                                                                                                                  | Stage 2                                |
| T10 | Forged messages sent to the ingestion webhook         | Webhook on the Tailscale address only, shared secret, logged rejections                                                                                                                                                                             | Stage 2                                |
| T11 | Prompt injection through SMS or email text            | Untrusted text parsed by a model with no tools; only structured fields go onward; red-team tests                                                                                                                                                    | Stage 3–4, 8                           |
| T12 | Personal data sent to the cloud LLM                   | Privacy gateway: pseudonyms, field allow-list, block and log; no identity, raw text or balances                                                                                                                                                     | Stage 4                                |
| T13 | LLM states wrong numbers or invented funds            | Code calculates; verifier rejects answers that don't match tool results                                                                                                                                                                             | Stage 4, 6                             |
| T14 | Data loss (disk failure, bad migration)               | Docker volumes now; encrypted backups with tested restore                                                                                                                                                                                           | Stage 8                                |
| T16 | Export CSV exposed in email or a spreadsheet          | Sent only from and to the owner's own Gmail (app password, TLS on port 465); address stored encrypted and shown masked; subject and body carry no amounts; formula cells prefixed with `'`; local exports are 0600. The CSV itself is plain (D-025) | ⚠️ Accepted (D-025)                    |
| T17 | Ledger wiped by a mistaken tap or an old button       | `/delete_all` only soft-deletes, with Undo; confirmation expires after 5 minutes; the API needs the exact `DELETE ALL` phrase; a real wipe is only the laptop script `db:purge`, which needs a terminal and the typed DB name (D-024)               | ✅ Stage 1                             |
| T15 | Vulnerable dependency                                 | Lockfiles committed; `npm audit` on production deps (0 findings at Stage 0)                                                                                                                                                                         | Ongoing                                |

## Accepted risks

1. **Unencrypted laptop disk** (T6, D-009) until the always-on mini PC with full-disk encryption. Decided: manual entries are allowed on the laptop, with the `note` field encrypted in code; no bank SMS or full account numbers until the mini PC. Statements are allowed from Stage 2A (D-027): amounts, dates, categories and reference numbers are then readable on a stolen laptop, and a deleted file may be recoverable from the SSD.
2. **Telegram sees chat content** (T8). Keep messages to categories and totals.
3. **A single laptop is a single point of failure** until backups exist (Stage 8).
4. **Export CSVs sit in Gmail unencrypted** (T16, D-025). The only new outbound connection is SMTP to `smtp.gmail.com:465`, made only when `/export` is pressed. Delete export emails after saving the file; revoke the app password if the laptop is lost.

## Owner checklist

- [x] Telegram 2-step verification on (Settings → Privacy and Security)
- [x] `sudo ufw default deny incoming && sudo ufw enable`
- [x] BotFather: `/setjoingroups` → Disable
- [x] Tailscale: only my own devices in the tailnet
