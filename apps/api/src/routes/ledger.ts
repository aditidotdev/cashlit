import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type AppConfig, kindFits } from "../config";
import { parseDateText } from "../ledger/dates";
import { formatPaise, parseAmountToPaise } from "../ledger/money";
import { PERIODS, periodBounds, withLocalDate } from "../ledger/periods";
import {
  createPartsParser,
  type ParsedPart,
  type QuickLogError,
  type QuickLogParser,
} from "../ledger/quicklog";
import {
  type LedgerRepo,
  type NewPart,
  needsCategory,
  type Summary,
  type SummarySide,
  type TransactionPatch,
  type TransactionView,
} from "../ledger/repo";
import { type App, actorOf, idParams, parse, safeErrorInfo, ValidationError } from "./http";

export interface LedgerRouteDeps {
  repo: LedgerRepo;
  config: AppConfig;
  parseQuickLog: QuickLogParser;
  /** Injectable clock for tests. */
  now?: () => Date;
  /** Runs after an entry was logged, edited or restored. Returns how many entries it changed. */
  afterChange?: () => Promise<number>;
}

// ---------------------------------------------------------------------------
// Response shapes (what the bot and dashboard see)
// ---------------------------------------------------------------------------

export function transactionDto(t: TransactionView) {
  return {
    id: t.id,
    amountPaise: t.amountPaise,
    amount: formatPaise(t.amountPaise),
    direction: t.direction,
    occurredAt: t.occurredAt.toISOString(),
    paymentMethod: t.paymentMethod,
    account: { slug: t.account.slug, label: t.account.label },
    category: t.category,
    parts: t.parts.map((p) => ({ ...p, amount: formatPaise(p.amountPaise) })),
    payeeName: t.payeeName,
    payeeFromBank: t.payeeFromBank,
    note: t.note,
    source: t.source,
    status: t.status,
    deleted: t.deletedAt !== null,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

/**
 * Text the parser couldn't read. The two sums are the one exception to "errors
 * never echo input" (D-022, D-037): without them the owner can't find the mistake.
 */
const unparseableDto = ({ reason, sums }: QuickLogError) => ({
  error: "unparseable" as const,
  reason,
  ...(sums && {
    sums: { parts: formatPaise(sums.partsPaise), total: formatPaise(sums.totalPaise) },
  }),
});

function sideDto(side: SummarySide) {
  return {
    totalPaise: side.totalPaise,
    total: formatPaise(side.totalPaise),
    count: side.count,
    byCategory: side.byCategory.map((l) => ({
      category: l.category,
      totalPaise: l.totalPaise,
      total: formatPaise(l.totalPaise),
      count: l.count,
    })),
  };
}

export function summaryDto(s: Summary) {
  return {
    period: s.bounds.period,
    firstDay: s.bounds.firstDay,
    lastDay: s.bounds.lastDay,
    startUtc: s.bounds.start.toISOString(),
    endUtc: s.bounds.end.toISOString(),
    debit: sideDto(s.debit),
    credit: sideDto(s.credit),
    moved: { ...s.moved, total: formatPaise(s.moved.totalPaise) },
    count: s.count,
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerLedgerRoutes(app: App, deps: LedgerRouteDeps): void {
  const { repo, config } = deps;
  const limits = config.ledger.limits;
  const now = deps.now ?? (() => new Date());

  /** The entry as it is once the follow-up ran. The change is saved, so a failure is only logged. */
  async function followUp(
    req: Pick<FastifyRequest, "log">,
    saved: TransactionView,
  ): Promise<TransactionView> {
    try {
      const changed = (await deps.afterChange?.()) ?? 0;
      return changed > 0 ? ((await repo.get(saved.id)) ?? saved) : saved;
    } catch (err) {
      req.log.error({ event: "after_change_failed", error: safeErrorInfo(err) }, "not re-matched");
      return saved;
    }
  }

  const parseParts = createPartsParser(config);

  async function fileParts(parts: readonly ParsedPart[]): Promise<NewPart[]> {
    const ids = new Map((await repo.listCategories()).map((c) => [c.slug, c.id]));
    return parts.map(({ amountPaise, categorySlug, label }) => ({
      amountPaise,
      categoryId: categorySlug === null ? null : (ids.get(categorySlug) ?? null),
      label,
    }));
  }

  // --- input schemas, limits from config/ledger.yaml ---
  const amountPaise = z.number().int().min(limits.min_amount_paise).max(limits.max_amount_paise);
  const direction = z.enum(["debit", "credit"]);
  const paymentMethod = z.string().refine((m) => config.ledger.payment_methods.includes(m));
  const occurredAt = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
  const categoryId = z.number().int().positive().max(32_767);
  const note = z.string().max(limits.max_note_chars);
  const payeeName = z.string().max(limits.max_payee_chars);
  const clientRef = z.string().regex(/^[A-Za-z0-9:_-]{1,100}$/);

  const quickLogBody = z.strictObject({
    // The parser enforces the real limit (max_quicklog_chars) and says "too_long".
    text: z.string().max(4096),
    clientRef: clientRef.optional(),
  });

  const createBody = z.strictObject({
    amountPaise,
    direction,
    occurredAt: occurredAt.optional(),
    paymentMethod: paymentMethod.optional(),
    categoryId: categoryId.nullable().optional(),
    payeeName: payeeName.nullable().optional(),
    note: note.nullable().optional(),
    clientRef: clientRef.optional(),
  });

  const patchBody = z
    .strictObject({
      amountPaise: amountPaise.optional(),
      direction: direction.optional(),
      occurredAt: occurredAt.optional(),
      paymentMethod: paymentMethod.optional(),
      categoryId: categoryId.nullable().optional(),
      payeeName: payeeName.nullable().optional(),
      note: note.nullable().optional(),
      // Typed in chat and parsed here, so every interface reads amounts and dates the same way.
      amountText: z.string().max(24).optional(),
      dateText: z.string().max(20).optional(),
      /** "300 food 200 makeup" splits the entry; null puts it back into one piece. */
      splitText: z.string().max(4096).nullable().optional(),
      /** Files one part of a split entry. */
      partCategory: z
        .strictObject({ position: z.number().int().min(1).max(limits.max_parts), categoryId })
        .optional(),
    })
    .refine((p) => Object.keys(p).length > 0)
    .refine((p) => !(p.amountText !== undefined && p.amountPaise !== undefined), {
      path: ["amountText"],
    })
    .refine((p) => !(p.dateText !== undefined && p.occurredAt !== undefined), {
      path: ["dateText"],
    });

  const listQuery = z.strictObject({
    from: occurredAt.optional(),
    to: occurredAt.optional(),
    limit: z.coerce.number().int().min(1).max(limits.max_list_page).optional(),
    cursor: z.string().max(200).optional(),
  });

  const summaryQuery = z.strictObject({ period: z.enum(PERIODS) });
  const categoriesQuery = z.strictObject({
    kind: z.enum(["expense", "income", "transfer"]).optional(),
    /** Only categories an entry in this direction can have. */
    direction: direction.optional(),
  });

  // --- quick log: free text → parsed → saved ---
  app.post("/v1/quick-log", async (req, reply) => {
    const body = parse(quickLogBody, req.body);
    const actor = actorOf(req);
    const parsed = deps.parseQuickLog(body.text, now());
    if (!parsed.ok) return reply.code(422).send(unparseableDto(parsed));

    const categories = await repo.listCategories();
    const categoryId = parsed.categorySlug
      ? (categories.find((c) => c.slug === parsed.categorySlug)?.id ?? null)
      : null;
    const { created, transaction: saved } = await repo.create(
      {
        amountPaise: parsed.amountPaise,
        direction: parsed.direction,
        occurredAt: parsed.occurredAt,
        paymentMethod: parsed.paymentMethod,
        categoryId,
        parts: await fileParts(parsed.parts),
        payeeName: parsed.payeeName,
        note: parsed.note,
        source: "manual",
        clientRef: body.clientRef ?? null,
      },
      actor,
    );
    const transaction = created ? await followUp(req, saved) : saved;
    return reply.code(created ? 201 : 200).send({
      created,
      needsCategory: needsCategory(transaction),
      transaction: transactionDto(transaction),
    });
  });

  // --- structured create (dashboard, scripts) ---
  app.post("/v1/transactions", async (req, reply) => {
    const body = parse(createBody, req.body);
    const { created, transaction: saved } = await repo.create(
      {
        ...body,
        occurredAt: body.occurredAt ?? now(),
        paymentMethod: body.paymentMethod ?? config.quicklog.default_payment_method,
        source: "manual",
        clientRef: body.clientRef ?? null,
      },
      actorOf(req),
    );
    const transaction = created ? await followUp(req, saved) : saved;
    return reply
      .code(created ? 201 : 200)
      .send({ created, transaction: transactionDto(transaction) });
  });

  app.get("/v1/transactions", async (req) => {
    const q = parse(listQuery, req.query, "query");
    const { items, nextCursor } = await repo.list(q);
    return { items: items.map(transactionDto), nextCursor };
  });

  app.get("/v1/transactions/:id", async (req, reply) => {
    const { id } = parse(idParams, req.params, "id");
    const t = await repo.get(id);
    if (!t) return reply.code(404).send({ error: "not_found" });
    return { transaction: transactionDto(t) };
  });

  app.patch("/v1/transactions/:id", async (req, reply) => {
    const { id } = parse(idParams, req.params, "id");
    const { amountText, dateText, splitText, ...fields } = parse(patchBody, req.body);
    const patch: TransactionPatch = fields;
    const actor = actorOf(req);
    if (amountText !== undefined) {
      const paise = parseAmountToPaise(amountText);
      if (paise === null) throw new ValidationError("amountText");
      patch.amountPaise = paise;
    }
    if (dateText !== undefined) {
      const tz = config.ledger.display_timezone;
      const date = parseDateText(dateText, now(), tz, config.quicklog);
      if (date === null) throw new ValidationError("dateText");
      const current = await repo.get(id);
      if (!current) return reply.code(404).send({ error: "not_found" });
      patch.occurredAt = withLocalDate(current.occurredAt, date, tz); // keep the time of day
    }
    if (splitText === null) patch.parts = null;
    else if (splitText !== undefined) {
      const current = await repo.get(id);
      if (!current) return reply.code(404).send({ error: "not_found" });
      const parsed = parseParts(splitText, current.amountPaise);
      if (!parsed.ok) return reply.code(422).send(unparseableDto(parsed));
      patch.parts = await fileParts(parsed.parts);
    }
    const saved = await repo.update(id, patch, actor);
    return { transaction: transactionDto(await followUp(req, saved)) };
  });

  app.delete("/v1/transactions/:id", async (req) => {
    const { id } = parse(idParams, req.params, "id");
    const { changed, transaction } = await repo.softDelete(id, actorOf(req));
    return { changed, transaction: transactionDto(transaction) };
  });

  app.post("/v1/transactions/:id/restore", async (req) => {
    const { id } = parse(idParams, req.params, "id");
    const { changed, transaction } = await repo.restore(id, actorOf(req));
    return { changed, transaction: transactionDto(await followUp(req, transaction)) };
  });

  // --- totals ---
  app.get("/v1/summary", async (req) => {
    const { period } = parse(summaryQuery, req.query, "period");
    const bounds = periodBounds(
      period,
      now(),
      config.ledger.display_timezone,
      config.ledger.week_starts_on,
    );
    return summaryDto(await repo.summary(bounds));
  });

  // --- categories for pickers ---
  app.get("/v1/categories", async (req) => {
    const { kind, direction } = parse(categoriesQuery, req.query, "kind");
    const all = await repo.listCategories();
    return {
      categories: all.filter(
        (c) => (!kind || c.kind === kind) && (!direction || kindFits(c.kind, direction)),
      ),
    };
  });
}
