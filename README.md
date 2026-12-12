# Paisa Buddy

A self-hosted, single-user personal finance agent used through Telegram. It tracks spending, plans investments around goals and sends reminders. It is read-only: it never logs into a bank or moves money.

**Status:** Stage 0 (setup and foundations) complete. Next: Stage 1, core ledger and manual entry.

## Layout

| Path               | What                                                                    |
| ------------------ | ----------------------------------------------------------------------- |
| `apps/bot/`        | Telegram bot (grammY, long polling). Calls the API only.                |
| `apps/api/`        | Backend API (Fastify, Drizzle, Postgres).                               |
| `packages/shared/` | Shared TypeScript: logger with redaction, env helpers, time formatting. |
| `services/parser/` | Python: parsing and maths (from Stage 1).                               |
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

| Command                           | What                                                                                      |
| --------------------------------- | ----------------------------------------------------------------------------------------- |
| `npm test`                        | TypeScript tests (Vitest). The Postgres integration test runs when `DATABASE_URL` is set. |
| `npm run test:py`                 | Python tests (pytest via uv)                                                              |
| `npm run lint` / `npm run format` | Biome check / fix                                                                         |
| `npm run typecheck`               | TypeScript type check                                                                     |
| `npm run db:generate`             | Create a SQL migration from schema changes                                                |

Logs are JSON. For readable output: `npm run dev:api | npx pino-pretty`.

## Security

See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md). In short: nothing listens on a public interface, the bot answers only its owner, secrets live only in `.env`, and logs are redacted.
