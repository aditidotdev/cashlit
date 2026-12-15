import { z } from "zod";
import type { AppConfig } from "../config";
import { LINE_KINDS } from "../config/reconcile";
import { formatPaise } from "../ledger/money";
import { ANSWERS, type Reconciler, StatementRejected } from "../reconcile";
import { isDay } from "../reconcile/days";
import type { ReconcileQueries, Tally } from "../reconcile/queries";
import { type App, actorOf, idParams, parse, UUID } from "./http";
import { transactionDto } from "./ledger";

export interface ReconcileRouteDeps {
  reconciler: Reconciler;
  queries: ReconcileQueries;
}

/** A year of lines is about 200 KB; every other route keeps the small default. */
const IMPORT_BODY_LIMIT = 1024 * 1024;

const tallyDto = (t: Tally) => ({ ...t, total: formatPaise(t.totalPaise) });

/** Statement import, the review queue and what's left unexplained. */
export function registerReconcileRoutes(
  app: App,
  {
    reconciler,
    queries,
    config,
    now,
  }: ReconcileRouteDeps & { config: AppConfig; now?: () => Date },
): void {
  const { limits, payment_methods } = config.ledger;

  const day = z.string().refine(isDay);
  const paise = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
  const line = z.strictObject({
    row: z.number().int().positive(),
    date: day,
    direction: z.enum(["debit", "credit"]),
    amountPaise: paise.positive(),
    balancePaise: paise,
    method: z.string().refine((m) => payment_methods.includes(m)),
    refNo: z
      .string()
      .regex(/^[A-Za-z0-9]{1,40}$/)
      .nullable(),
    payee: z.string().trim().min(1).max(limits.max_payee_chars).nullable(),
    upiId: z.string().min(1).max(100).nullable(),
    note: z.string().max(limits.max_note_chars).nullable(),
    kind: z.enum(LINE_KINDS).nullable(),
  });
  const importBody = z.strictObject({
    dryRun: z.boolean(),
    statement: z.strictObject({
      accountLast4: z.string().regex(/^[0-9]{4}$/),
      periodStart: day,
      periodEnd: day,
      lastDayPartial: z.boolean(),
      openingPaise: paise,
      closingPaise: paise,
      lines: z.array(line).max(config.reconcile.max_lines),
    }),
  });

  app.post("/v1/statements/import", { bodyLimit: IMPORT_BODY_LIMIT }, async (req, reply) => {
    const { dryRun, statement } = parse(importBody, req.body);
    try {
      const report = await reconciler.importStatement(statement, actorOf(req), {
        dryRun,
        now: now?.(),
      });
      req.log.info({ event: "statement_import", dryRun, counts: report.counts }, "statement read");
      return { dryRun, ...report };
    } catch (err) {
      if (!(err instanceof StatementRejected)) throw err;
      req.log.warn({ event: "statement_rejected", reason: err.code, row: err.row }, "refused");
      return reply.code(422).send({
        error: "statement_rejected",
        reason: err.code,
        row: err.row ?? null,
        day: err.day ?? null,
      });
    }
  });

  app.get("/v1/reconciliation", async () => {
    const s = await queries.status();
    const { undone, held, missing } = s.unexplained;
    return {
      lastImportAt: s.lastImportAt?.toISOString() ?? null,
      coveredUpTo: s.coveredUpTo,
      gaps: s.gaps,
      unexplained: {
        undone: tallyDto(undone),
        held: tallyDto(held),
        missing: tallyDto(missing),
        all: tallyDto({
          count: undone.count + held.count + missing.count,
          totalPaise: undone.totalPaise + held.totalPaise + missing.totalPaise,
        }),
      },
    };
  });

  const nextQuery = z.strictObject({ after: z.string().regex(UUID).optional() });
  app.get("/v1/review/next", async (req) => {
    const { after } = parse(nextQuery, req.query, "after");
    const { remaining, card } = await queries.nextReview(after);
    if (!card) return { remaining, card };
    if (card.type === "unread_screenshot") {
      const { amountPaise, sharedAt, occurredAt, ...rest } = card;
      return {
        remaining,
        card: {
          ...rest,
          sharedAt: sharedAt.toISOString(),
          amount: amountPaise === null ? null : formatPaise(amountPaise),
          occurredAt: occurredAt?.toISOString() ?? null,
        },
      };
    }
    const transaction = transactionDto(card.transaction);
    return {
      remaining,
      card:
        card.type === "confirm_match"
          ? {
              ...card,
              line: { ...card.line, amount: formatPaise(card.line.amountPaise) },
              transaction,
            }
          : { ...card, transaction },
    };
  });

  const resolveBody = z.strictObject({ answer: z.enum(ANSWERS) });
  app.post("/v1/review/:id/resolve", async (req) => {
    const { id } = parse(idParams, req.params, "id");
    const { answer } = parse(resolveBody, req.body);
    const { changed, transaction } = await reconciler.resolve(id, answer, actorOf(req));
    return { changed, transaction: transactionDto(transaction) };
  });

  app.get("/v1/filing", async () => ({ filing: await queries.filing(now?.()) }));

  app.get("/v1/sources", async () => ({
    sources: (await queries.sources()).map((s) => ({
      ...s,
      lastSeenAt: s.lastSeenAt?.toISOString() ?? null,
    })),
  }));
}
