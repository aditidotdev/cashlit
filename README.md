# Cashlit

A self-hosted personal finance agent used through Telegram, by its owner and a few people they trust (each one's data kept apart). It tracks spending, plans investments around goals and sends reminders. It is read-only: it never logs into a bank or moves money.

**Status:** Stages 0–3 complete: core ledger, statement import and reconciliation, Google Pay screenshots, more than one user, categorisation, budgets, reports and reminders. Stage 2C (SMS and email) is on hold.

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

Needs Node 24 (`nvm use`), Docker, and [uv](https://docs.astral.sh/uv/) for the Python service. Reading screenshots also needs Tesseract: `sudo apt install tesseract-ocr`.

```bash
cp .env.example .env          # fill in the values (see comments in the file)
npm install
docker compose up -d          # Postgres + Redis on 127.0.0.1
npm run db:migrate
npm run whoami                # once: prints your Telegram user ID for .env
npm run users -- add me <ID>  # once: you as the first user (or `claim`, see below)
npm run dev                   # API + bot (long polling)
```

Then send `/start` to your bot.

| Command                              | What                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `npm test`                           | TypeScript tests (Vitest). Postgres integration tests run when `TEST_DATABASE_URL` is set (see below). |
| `npm run test:py`                    | Python tests (pytest via uv)                                                                           |
| `npm run lint` / `npm run format`    | Biome check / fix                                                                                      |
| `npm run typecheck`                  | TypeScript type check                                                                                  |
| `npm run statement:import -- --user LABEL FILE` | Import a bank statement (see below)                                                         |
| `npm run users -- list`              | Who may use Cashlit (see "More than one person")                                                       |
| `npm run screenshot:inspect -- FILE` | Show how a Google Pay screenshot is read, with everything personal masked                              |
| `npm run db:generate`                | Create a SQL migration from schema changes                                                             |

**Statement layout.** `npm run statement:inspect -- <file>` prints the layout of a bank statement (Excel, CSV or PDF) with names, numbers and amounts masked. `npm run statement:check -- <file>` reads a whole SBI `.xlsx` statement and reports counts only; it saves nothing. Keep statements in `data/inbox/` (git-ignored) and delete them when done.

**What you can type.** An amount, plus any of these in any order and any case: a category name (`200 transport`, `400 eating out`) or an everyday word (`250 chai`), a date (`10/12`, `10 dec`, `friday`, `last friday`, `parso`, `2 days ago`), a payment method (`cash`, `card`) and a payee (`to Rohit`, `from papa`). Without a date it means today. Add your own words in `config/quicklog.yaml`.

**One payment, several categories.** `500 blinkit 300 food 200 makeup` saves one ₹500 payment with two parts; `rest` takes what is left (`500 blinkit 300 food rest makeup`). It matches the bank's single ₹500 line. A payment that came from the statement can be split with ✏️ Edit → ✂️ Split.

**Statement import.** With the API running, `npm run statement:import -- --user me data/inbox/FILE.xlsx` shows what would be matched and added, asks, imports, and deletes the file (`--keep` leaves it). Importing the same or an overlapping file again adds nothing twice. Import weekly, fortnightly or monthly, as long as the files together leave no days out. Then send `/review` in Telegram to answer what the statement left open, and `/status` to see how far your statements reach. Payees from the bank are not shown in the chat; find them in the import preview or with `npm run export:local`. The bot reminds you once when your last statement is 15 days old, never between midnight and 9 am; change both in `config/ingestion.yaml`.

**Google Pay screenshots.** Share a payment's screenshot from the phone, and it is added to the ledger; the bot sends the entry with its usual buttons. The image goes straight to your machine over Tailscale, is read there with Tesseract, and is never saved. Sharing the same payment twice adds it once. A screenshot that can't be read with certainty is not added: the bot says why, and it waits in `/review`. Set it up once:

1. Run `npm run users -- token me` (each person gets their own). It prints the token once: keep it for step 3 only. A new one replaces the old.
2. Let your own Tailscale devices reach this one path. The API itself stays on 127.0.0.1. Use `serve`, never `funnel`: that one is public.

   ```bash
   tailscale serve --bg --http=80 --set-path=/v1/ingest/screenshot \
     http://127.0.0.1:3000/v1/ingest/screenshot
   tailscale serve status      # shows the address; `tailscale serve reset` turns it off
   ```

3. On the phone, in the [HTTP Shortcuts](https://http-shortcuts.rmy.ch/) app, create a shortcut:
   - Method `POST`, URL `http://<laptop>.<tailnet>.ts.net/v1/ingest/screenshot` (the name, not the 100.x address)
   - Header `Authorization` with the value `Bearer <your token from step 1>`
   - Request body: a file, taken from what is shared. If the app asks for a content type, use `image/png` or `image/jpeg`, whichever your screenshots are
   - Make it available in Android's share menu
4. From the phone, check that `http://<laptop>.<tailnet>.ts.net/v1/status` is refused.

Share the screen that shows the UPI transaction ID. If screenshots are refused, `npm run screenshot:inspect -- FILE` shows what was recognised without showing names or numbers; the patterns are in `config/screenshot.yaml`. Keep test images in `data/` (git-ignored) and delete them when done.

**Categories without asking.** A payment that arrives without a category is filed by its note ("chai"), then by your last answers for that payee, then by the merchant's name (Swiggy). What isn't certain waits in `/review`, to confirm or change. The words are `category_keywords` in `config/quicklog.yaml`; local shops don't belong there, they are remembered from your answers. `/status` shows how many entries were filed without you.

**Budgets, reports and bills.** Every Sunday at 20:00 the bot sends the week, and on the 1st at 10:00 the month before. Set budgets with `/budgets` and bills with `/bills` in the chat; the bot then warns when a budget runs ahead of the month and reminds you before a bill is due. Times and thresholds are in `config/reminders.yaml`.

If you made `config/budgets.yaml` or `config/bills.yaml` before, the API copies them into the database once, on its first start with empty tables. After that the files are ignored and can be deleted.

**More than one person.** Each person has their own entries, payees, statements, `/review`, budgets, bills, reminders and export address; nobody sees or changes anyone else's (D-047). Categories and config are shared. To add someone (up to 10):

1. They send any message to the bot while `npm run whoami` runs (stop `npm run dev` first): it prints their Telegram ID.
2. `npm run users -- add brother <ID>`, then add the ID to `ALLOWED_TELEGRAM_USER_IDS` in `.env` (comma-separated) and restart `npm run dev`.
3. For screenshots: `npm run users -- token brother`, and in the Tailscale admin console share only this laptop with their Tailscale account (not your whole tailnet). They set up HTTP Shortcuts as above with their own token.
4. Their statements: `npm run statement:import -- --user brother FILE`.

`npm run users -- disable brother` turns someone off at once (their data stays). Everyone's data is encrypted with the same keys on your laptop, so you as the admin could read it: tell them. `npm run db:purge` erases everyone's data.

**Upgrading from one user.** `npm run db:migrate` gives all existing data to a user labelled `owner`. Then run `npm run users -- claim owner <your Telegram ID>` once, before starting the bot. `ALLOWED_TELEGRAM_USER_ID` in an old `.env` still works; `INGEST_TOKEN` is no longer read, so make a new phone token with `npm run users -- token owner`.

**Test database.** Integration tests never touch the real ledger. They use `cashlit_test`, and refuse to run against a database whose name doesn't end in `_test`. Create it once, then set `TEST_DATABASE_URL` in `.env`:

```bash
docker compose exec postgres sh -c 'createdb -U "$POSTGRES_USER" cashlit_test'
```

Logs are JSON. For readable output: `npm run dev:api | npx pino-pretty`.

## Security

See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md). In short: nothing listens on a public interface, the phone can reach one route with its user's own token, the bot answers only the users you added, each one's data is kept apart, secrets live only in `.env`, and logs are redacted.
