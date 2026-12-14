# Cashlit

A self-hosted, single-user personal finance agent used through Telegram. It tracks spending, plans investments around goals and sends reminders. It is read-only: it never logs into a bank or moves money.

**Status:** Stage 1 (core ledger and manual entry) complete. In progress: Stage 2A, statement import and reconciliation.

## Layout

| Path               | What                                                                    |
| ------------------ | ----------------------------------------------------------------------- |
| `apps/bot/`        | Telegram bot (grammY, long polling). Calls the API only.                |
| `apps/api/`        | Backend API (Fastify, Drizzle, Postgres).                               |
| `packages/shared/` | Shared TypeScript: logger with redaction, env helpers, time formatting. |
| `services/parser/` | Python: parsing and maths (from Stage 2).                               |
| `config/`          | Rules, thresholds and redaction patterns.                               |
| `docs/`            | Threat model and other docs.                                            |
| `DECISIONS.md`     | Design decisions and their reasons.                                     |

## Run it

Needs Node 24 (`nvm use`), Docker, and [uv](https://docs.astral.sh/uv/) for the Python service.

```bash
cp .env.example .env          # fill in the values (see comments in the file)
npm install
docker compose up -d          # Postgres + Redis on 127.0.0.1
npm run db:migrate
npm run whoami                # once: prints your Telegram user ID for .env
npm run dev                   # API + bot (long polling)
```

Then send `/start` to your bot.

| Command                            | What                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `npm test`                         | TypeScript tests (Vitest). Postgres integration tests run when `TEST_DATABASE_URL` is set (see below). |
| `npm run test:py`                  | Python tests (pytest via uv)                                                                           |
| `npm run lint` / `npm run format`  | Biome check / fix                                                                                      |
| `npm run typecheck`                | TypeScript type check                                                                                  |
| `npm run statement:import -- FILE` | Import a bank statement (see below)                                                                    |
| `npm run db:generate`              | Create a SQL migration from schema changes                                                             |

**Statement layout.** `npm run statement:inspect -- <file>` prints the layout of a bank statement (Excel, CSV or PDF) with names, numbers and amounts masked. `npm run statement:check -- <file>` reads a whole SBI `.xlsx` statement and reports counts only; it saves nothing. Keep statements in `data/inbox/` (git-ignored) and delete them when done.

**What you can type.** An amount, plus any of these in any order and any case: a category name (`200 transport`, `400 eating out`) or an everyday word (`250 chai`), a date (`10/12`, `10 dec`, `friday`, `last friday`, `parso`, `2 days ago`), a payment method (`cash`, `card`) and a payee (`to Rohit`, `from papa`). Without a date it means today. Add your own words in `config/quicklog.yaml`.

**One payment, several categories.** `500 blinkit 300 food 200 makeup` saves one ₹500 payment with two parts; `rest` takes what is left (`500 blinkit 300 food rest makeup`). It matches the bank's single ₹500 line. A payment that came from the statement can be split with ✏️ Edit → ✂️ Split.

**Statement import.** With the API running, `npm run statement:import -- data/inbox/FILE.xlsx` shows what would be matched and added, asks, imports, and deletes the file (`--keep` leaves it). Importing the same or an overlapping file again adds nothing twice. Import weekly, fortnightly or monthly, as long as the files together leave no days out. Then send `/review` in Telegram to answer what the statement left open, and `/status` to see how far your statements reach. Payees from the bank are not shown in the chat; find them in the import preview or with `npm run export:local`. The bot reminds you once when your last statement is 15 days old, never between midnight and 9 am; change both in `config/ingestion.yaml`.

**Test database.** Integration tests never touch the real ledger. They use `cashlit_test`, and refuse to run against a database whose name doesn't end in `_test`. Create it once, then set `TEST_DATABASE_URL` in `.env`:

```bash
docker compose exec postgres sh -c 'createdb -U "$POSTGRES_USER" cashlit_test'
```

Logs are JSON. For readable output: `npm run dev:api | npx pino-pretty`.

## Security

See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md). In short: nothing listens on a public interface, the bot answers only its owner, secrets live only in `.env`, and logs are redacted.
