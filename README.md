# Paisa Buddy

A self-hosted, single-user personal finance agent used through Telegram. It tracks spending, plans investments around goals and sends reminders. It is read-only: it never logs into a bank or moves money.

**Status:** Stage 0, setup and foundations.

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
