import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, isNull, lt, or, sql } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import { type AppConfig, accountForMethod, kindFits } from "../config";
import type { FieldCipher } from "../crypto";
import type * as schema from "../db/schema";
import {
  type AUDIT_ACTORS,
  accounts,
  auditLog,
  categories,
  payees,
  type sourceEnum,
  statementLines,
  transactions,
} from "../db/schema";
import { sumToPaise } from "./money";
import type { PeriodBounds } from "./periods";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Actor = (typeof AUDIT_ACTORS)[number];
export type Direction = "debit" | "credit";
export type Source = (typeof sourceEnum.enumValues)[number];
export type Status = "confirmed" | "unconfirmed";

/**
 * A payee as the bank writes it. Banks cut names short, so the same name can be
 * several people: the UPI ID is part of who it is (D-032).
 */
export interface BankPayee {
  name: string;
  upiId: string | null;
}

export interface NewTransaction {
  amountPaise: number;
  direction: Direction;
  occurredAt: Date;
  paymentMethod: string;
  categoryId?: number | null;
  payeeName?: string | null;
  /** Instead of payeeName, for entries made from a statement. */
  bankPayee?: BankPayee | null;
  note?: string | null;
  source?: Source;
  refNo?: string | null;
  /** Idempotency key: the same key always maps to the same transaction. */
  clientRef?: string | null;
  /** Default: confirmed when a category is set, unconfirmed otherwise. */
  status?: Status;
}

export interface TransactionPatch {
  amountPaise?: number;
  direction?: Direction;
  occurredAt?: Date;
  paymentMethod?: string;
  categoryId?: number | null;
  payeeName?: string | null;
  note?: string | null;
  /** Set by reconciliation only; the HTTP routes don't accept these two. */
  bankPayee?: BankPayee;
  refNo?: string;
}

export interface CategoryRef {
  id: number;
  slug: string;
  name: string;
  emoji: string;
  kind: string;
  parentId: number | null;
}

/** A transaction as callers see it: decrypted, joined, no ciphertext. */
export interface TransactionView {
  id: string;
  amountPaise: number;
  direction: Direction;
  occurredAt: Date;
  paymentMethod: string;
  account: { id: number; slug: string; label: string };
  category: CategoryRef | null;
  payeeName: string | null;
  /** The name is the bank's, not typed by the owner: it must not be shown in a chat. */
  payeeFromBank: boolean;
  note: string | null;
  source: Source;
  refNo: string | null;
  status: Status;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface SummaryLine {
  /** Top-level category (children roll up into their parent); null = uncategorised. */
  category: Omit<CategoryRef, "parentId" | "kind"> | null;
  totalPaise: number;
  count: number;
}

export interface SummarySide {
  totalPaise: number;
  count: number;
  /** Largest first. */
  byCategory: SummaryLine[];
}

export interface Summary {
  bounds: PeriodBounds;
  /** Spent and received. Transfers are in neither. */
  debit: SummarySide;
  credit: SummarySide;
  /** Money moved between own pockets, both directions added up. */
  moved: { totalPaise: number; count: number };
  /** Every entry, transfers included. */
  count: number;
}

export interface ListOptions {
  from?: Date;
  to?: Date;
  limit?: number;
  cursor?: string;
}

/** Domain errors. Messages and fields never contain user data. */
export class LedgerError extends Error {
  constructor(
    /** reconciled: the bank statement confirms this value, so it can't be edited. */
    readonly code: "not_found" | "invalid" | "deleted" | "reconciled",
    readonly field?: string,
  ) {
    super(field ? `${code}: ${field}` : code);
    this.name = "LedgerError";
  }
}

export interface LedgerRepo {
  create(
    input: NewTransaction,
    actor: Actor,
  ): Promise<{ created: boolean; transaction: TransactionView }>;
  get(id: string): Promise<TransactionView | null>;
  list(options?: ListOptions): Promise<{ items: TransactionView[]; nextCursor: string | null }>;
  update(id: string, patch: TransactionPatch, actor: Actor): Promise<TransactionView>;
  softDelete(id: string, actor: Actor): Promise<{ changed: boolean; transaction: TransactionView }>;
  restore(id: string, actor: Actor): Promise<{ changed: boolean; transaction: TransactionView }>;
  softDeleteAll(actor: Actor): Promise<{ batchId: string; count: number }>;
  restoreAll(batchId: string, actor: Actor): Promise<{ count: number }>;
  summary(bounds: PeriodBounds): Promise<Summary>;
  /** Active (not archived) categories, parents first, in config order. */
  listCategories(): Promise<CategoryRef[]>;
  /** Every entry that counts (not undone), oldest first, decrypted: for export. */
  exportRows(): Promise<TransactionView[]>;
  /** How many entries count (not undone). */
  countActive(): Promise<number>;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/** Works for both the database and a transaction inside it. */
export type Executor = PgDatabase<PostgresJsQueryResultHKT, typeof schema>;
type TxRow = typeof transactions.$inferSelect;

export const PURPOSE = {
  note: "transactions.note",
  payeeName: "payees.display_name",
  payeeIdentifiers: "payees.raw_identifiers",
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EARLIEST = new Date("2000-01-01T00:00:00Z");
const DAY_MS = 86_400_000;

const statusFor = (categoryId: number | null | undefined): Status =>
  categoryId == null ? "unconfirmed" : "confirmed";

function encodeCursor(row: { occurredAt: Date; id: string }): string {
  return Buffer.from(`${row.occurredAt.toISOString()}|${row.id}`).toString("base64url");
}

function decodeCursor(cursor: string): { occurredAt: Date; id: string } {
  const [iso, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const occurredAt = new Date(iso ?? "");
  if (!id || !UUID.test(id) || Number.isNaN(occurredAt.getTime())) {
    throw new LedgerError("invalid", "cursor");
  }
  return { occurredAt, id };
}

/** `db` may be an open transaction: every write then happens inside it. */
export function createLedgerRepo(db: Executor, cipher: FieldCipher, config: AppConfig): LedgerRepo {
  const limits = config.ledger.limits;
  const methods = new Set(config.ledger.payment_methods);

  // --- validation (the API validates too; this is the last line of defence) ---

  function checkAmount(paise: number, max = limits.max_amount_paise): void {
    if (!Number.isSafeInteger(paise) || paise < limits.min_amount_paise || paise > max) {
      throw new LedgerError("invalid", "amountPaise");
    }
  }
  function checkMethod(method: string): void {
    if (!methods.has(method)) throw new LedgerError("invalid", "paymentMethod");
  }
  function checkOccurredAt(at: Date): void {
    const latest = Date.now() + limits.max_future_days * DAY_MS;
    if (Number.isNaN(at.getTime()) || at < EARLIEST || at.getTime() > latest) {
      throw new LedgerError("invalid", "occurredAt");
    }
  }
  function cleanText(value: string | null | undefined, max: number, field: string): string | null {
    if (value == null) return null;
    const text = value.trim();
    if (text.length === 0) return null;
    if (text.length > max) throw new LedgerError("invalid", field);
    return text;
  }

  async function checkCategory(ex: Executor, id: number, direction: Direction): Promise<void> {
    const [cat] = await ex
      .select({ kind: categories.kind, archivedAt: categories.archivedAt })
      .from(categories)
      .where(eq(categories.id, id));
    if (!cat || cat.archivedAt) throw new LedgerError("invalid", "categoryId");
    if (!kindFits(cat.kind, direction)) throw new LedgerError("invalid", "categoryKind");
  }

  async function accountIdFor(ex: Executor, method: string): Promise<number> {
    const slug = accountForMethod(config.ledger, method);
    const [row] = await ex
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.slug, slug));
    if (!row) throw new Error(`account "${slug}" is missing: has reference data been synced?`);
    return row.id;
  }

  /** Finds a payee by keyed name hash, creating it on first use. Keeps the first spelling. */
  async function payeeIdFor(ex: Executor, name: string | null): Promise<string | null> {
    if (name === null) return null;
    const nameHash = cipher.nameHash(name);
    const [row] = await ex
      .insert(payees)
      .values({ nameHash, displayNameEnc: cipher.encrypt(name, PURPOSE.payeeName) })
      .onConflictDoUpdate({ target: payees.nameHash, set: { nameHash: sql`excluded.name_hash` } })
      .returning({ id: payees.id });
    return row?.id ?? null;
  }

  /** One payee per bank name and UPI ID. Never merged with a payee the owner typed. */
  async function bankPayeeIdFor(ex: Executor, { name, upiId }: BankPayee): Promise<string> {
    const nameHash = cipher.fingerprint("bank_payee:v1", JSON.stringify([name, upiId]));
    const [row] = await ex
      .insert(payees)
      .values({
        nameHash,
        displayNameEnc: cipher.encrypt(name, PURPOSE.payeeName),
        rawIdentifiersEnc:
          upiId === null ? null : cipher.encrypt(JSON.stringify([upiId]), PURPOSE.payeeIdentifiers),
      })
      .onConflictDoUpdate({ target: payees.nameHash, set: { nameHash: sql`excluded.name_hash` } })
      .returning({ id: payees.id });
    if (!row) throw new Error("payee upsert returned nothing");
    return row.id;
  }

  async function isReconciled(ex: Executor, transactionId: string): Promise<boolean> {
    const [line] = await ex
      .select({ id: statementLines.id })
      .from(statementLines)
      .where(eq(statementLines.transactionId, transactionId));
    return line !== undefined;
  }

  async function audit(
    ex: Executor,
    entry: {
      entityType: string;
      entityId: string;
      action: (typeof auditLog.$inferInsert)["action"];
      actor: Actor;
      before?: unknown;
      after?: unknown;
    },
  ): Promise<void> {
    await ex.insert(auditLog).values({
      entityType: entry.entityType,
      entityId: entry.entityId,
      action: entry.action,
      actor: entry.actor,
      // Raw rows: encrypted columns stay ciphertext in the audit trail.
      before: entry.before ?? null,
      after: entry.after ?? null,
    });
  }

  // --- reading ---

  function viewQuery(ex: Executor) {
    return ex
      .select({
        t: transactions,
        account: { id: accounts.id, slug: accounts.slug, label: accounts.label },
        category: {
          id: categories.id,
          slug: categories.slug,
          name: categories.name,
          emoji: categories.emoji,
          kind: categories.kind,
          parentId: categories.parentId,
        },
        payeeNameEnc: payees.displayNameEnc,
        payeeHash: payees.nameHash,
      })
      .from(transactions)
      .innerJoin(accounts, eq(accounts.id, transactions.accountId))
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .leftJoin(payees, eq(payees.id, transactions.payeeId));
  }

  type ViewRow = Awaited<ReturnType<ReturnType<typeof viewQuery>["execute"]>>[number];

  function toView(row: ViewRow): TransactionView {
    const t = row.t;
    const payeeName = row.payeeNameEnc ? cipher.decrypt(row.payeeNameEnc, PURPOSE.payeeName) : null;
    return {
      id: t.id,
      amountPaise: t.amountPaise,
      direction: t.direction,
      occurredAt: t.occurredAt,
      paymentMethod: t.paymentMethod,
      account: row.account,
      category: row.category,
      payeeName,
      // Only typed payees are keyed by their name alone (see payeeIdFor and bankPayeeIdFor).
      payeeFromBank: payeeName !== null && row.payeeHash !== cipher.nameHash(payeeName),
      note: t.noteEnc ? cipher.decrypt(t.noteEnc, PURPOSE.note) : null,
      source: t.source,
      refNo: t.refNo,
      status: t.status,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      deletedAt: t.deletedAt,
    };
  }

  async function getView(ex: Executor, id: string): Promise<TransactionView | null> {
    if (!UUID.test(id)) return null;
    const [row] = await viewQuery(ex).where(eq(transactions.id, id));
    return row ? toView(row) : null;
  }

  async function mustGetView(ex: Executor, id: string): Promise<TransactionView> {
    const view = await getView(ex, id);
    if (!view) throw new LedgerError("not_found");
    return view;
  }

  /** Locks the row for the rest of the transaction. */
  async function lockRow(ex: Executor, id: string): Promise<TxRow> {
    if (!UUID.test(id)) throw new LedgerError("not_found");
    const [row] = await ex.select().from(transactions).where(eq(transactions.id, id)).for("update");
    if (!row) throw new LedgerError("not_found");
    return row;
  }

  // --- the repository ---

  return {
    async create(input, actor) {
      checkAmount(
        input.amountPaise,
        input.source === "statement" ? config.reconcile.max_amount_paise : undefined,
      );
      checkMethod(input.paymentMethod);
      checkOccurredAt(input.occurredAt);
      const note = cleanText(input.note, limits.max_note_chars, "note");
      const payeeName = cleanText(input.payeeName, limits.max_payee_chars, "payeeName");
      const clientRef = cleanText(input.clientRef, 100, "clientRef");
      const categoryId = input.categoryId ?? null;

      return db.transaction(async (tx) => {
        if (categoryId !== null) await checkCategory(tx, categoryId, input.direction);
        const [inserted] = await tx
          .insert(transactions)
          .values({
            amountPaise: input.amountPaise,
            direction: input.direction,
            occurredAt: input.occurredAt,
            accountId: await accountIdFor(tx, input.paymentMethod),
            payeeId: input.bankPayee
              ? await bankPayeeIdFor(tx, input.bankPayee)
              : await payeeIdFor(tx, payeeName),
            categoryId,
            paymentMethod: input.paymentMethod,
            source: input.source ?? "manual",
            refNo: input.refNo ?? null,
            clientRef,
            status: input.status ?? statusFor(categoryId),
            noteEnc: note === null ? null : cipher.encrypt(note, PURPOSE.note),
          })
          .onConflictDoNothing({ target: transactions.clientRef })
          .returning();

        if (!inserted) {
          // Same clientRef seen before (e.g. Telegram redelivered the message): return that row.
          const [existing] = await viewQuery(tx).where(
            eq(transactions.clientRef, clientRef as string),
          );
          if (!existing) throw new Error("conflicting clientRef row vanished");
          return { created: false, transaction: toView(existing) };
        }
        await audit(tx, {
          entityType: "transaction",
          entityId: inserted.id,
          action: "create",
          actor,
          after: inserted,
        });
        return { created: true, transaction: await mustGetView(tx, inserted.id) };
      });
    },

    get: (id) => getView(db, id),

    async list(options = {}) {
      const limit = Math.min(Math.max(options.limit ?? 20, 1), limits.max_list_page);
      const conditions = [isNull(transactions.deletedAt)];
      if (options.from) conditions.push(gte(transactions.occurredAt, options.from));
      if (options.to) conditions.push(lt(transactions.occurredAt, options.to));
      if (options.cursor) {
        const c = decodeCursor(options.cursor);
        const before = or(
          lt(transactions.occurredAt, c.occurredAt),
          and(eq(transactions.occurredAt, c.occurredAt), lt(transactions.id, c.id)),
        );
        if (before) conditions.push(before);
      }
      const rows = await viewQuery(db)
        .where(and(...conditions))
        .orderBy(desc(transactions.occurredAt), desc(transactions.id))
        .limit(limit + 1);
      const items = rows.slice(0, limit).map(toView);
      const last = items.at(-1);
      return { items, nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
    },

    async update(id, patch, actor) {
      return db.transaction(async (tx) => {
        const before = await lockRow(tx, id);
        if (before.deletedAt) throw new LedgerError("deleted");

        const next: Partial<typeof transactions.$inferInsert> = {};
        if (patch.amountPaise !== undefined && patch.amountPaise !== before.amountPaise) {
          checkAmount(patch.amountPaise);
          next.amountPaise = patch.amountPaise;
        }
        if (
          patch.occurredAt !== undefined &&
          patch.occurredAt.getTime() !== before.occurredAt.getTime()
        ) {
          checkOccurredAt(patch.occurredAt);
          next.occurredAt = patch.occurredAt;
        }
        if (patch.paymentMethod !== undefined && patch.paymentMethod !== before.paymentMethod) {
          checkMethod(patch.paymentMethod);
          next.paymentMethod = patch.paymentMethod;
          next.accountId = await accountIdFor(tx, patch.paymentMethod);
        }
        if (patch.note !== undefined) {
          const note = cleanText(patch.note, limits.max_note_chars, "note");
          const current = before.noteEnc ? cipher.decrypt(before.noteEnc, PURPOSE.note) : null;
          if (note !== current)
            next.noteEnc = note === null ? null : cipher.encrypt(note, PURPOSE.note);
        }
        if (patch.payeeName !== undefined) {
          const payeeName = cleanText(patch.payeeName, limits.max_payee_chars, "payeeName");
          const payeeId = await payeeIdFor(tx, payeeName);
          if (payeeId !== before.payeeId) next.payeeId = payeeId;
        }

        if (patch.bankPayee) next.payeeId = await bankPayeeIdFor(tx, patch.bankPayee);
        if (patch.refNo !== undefined && patch.refNo !== before.refNo) next.refNo = patch.refNo;

        const direction = patch.direction ?? before.direction;
        if (direction !== before.direction) next.direction = direction;
        const contradictsBank =
          next.amountPaise !== undefined ||
          next.direction !== undefined ||
          (next.accountId !== undefined && next.accountId !== before.accountId);
        if (contradictsBank && (await isReconciled(tx, id))) throw new LedgerError("reconciled");
        let categoryId = patch.categoryId !== undefined ? patch.categoryId : before.categoryId;
        if (patch.categoryId != null) {
          await checkCategory(tx, patch.categoryId, direction);
        } else if (patch.categoryId === undefined && categoryId !== null && next.direction) {
          // Flipping in/out: a category of the other kind no longer fits, so clear it.
          try {
            await checkCategory(tx, categoryId, direction);
          } catch {
            categoryId = null;
          }
        }
        if (categoryId !== before.categoryId) {
          next.categoryId = categoryId;
          next.status = statusFor(categoryId);
        }

        if (Object.keys(next).length === 0) return mustGetView(tx, id); // nothing changed, nothing audited

        const [after] = await tx
          .update(transactions)
          .set({ ...next, updatedAt: sql`now()` })
          .where(eq(transactions.id, id))
          .returning();
        await audit(tx, {
          entityType: "transaction",
          entityId: id,
          action: "update",
          actor,
          before,
          after,
        });
        return mustGetView(tx, id);
      });
    },

    async softDelete(id, actor) {
      return db.transaction(async (tx) => {
        const before = await lockRow(tx, id);
        if (before.deletedAt) return { changed: false, transaction: await mustGetView(tx, id) };
        const [after] = await tx
          .update(transactions)
          .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
          .where(eq(transactions.id, id))
          .returning();
        await audit(tx, {
          entityType: "transaction",
          entityId: id,
          action: "delete",
          actor,
          before,
          after,
        });
        return { changed: true, transaction: await mustGetView(tx, id) };
      });
    },

    async restore(id, actor) {
      return db.transaction(async (tx) => {
        const before = await lockRow(tx, id);
        if (!before.deletedAt) return { changed: false, transaction: await mustGetView(tx, id) };
        const [after] = await tx
          .update(transactions)
          .set({ deletedAt: null, deletedBatch: null, updatedAt: sql`now()` })
          .where(eq(transactions.id, id))
          .returning();
        await audit(tx, {
          entityType: "transaction",
          entityId: id,
          action: "restore",
          actor,
          before,
          after,
        });
        return { changed: true, transaction: await mustGetView(tx, id) };
      });
    },

    async softDeleteAll(actor) {
      const batchId = randomUUID();
      return db.transaction(async (tx) => {
        const rows = await tx
          .update(transactions)
          .set({ deletedAt: sql`now()`, deletedBatch: batchId, updatedAt: sql`now()` })
          .where(isNull(transactions.deletedAt))
          .returning({ id: transactions.id });
        // One audit entry for the batch; the rows themselves carry deleted_batch.
        await audit(tx, {
          entityType: "transaction_batch",
          entityId: batchId,
          action: "delete_all",
          actor,
          after: { count: rows.length },
        });
        return { batchId, count: rows.length };
      });
    },

    async restoreAll(batchId, actor) {
      if (!UUID.test(batchId)) throw new LedgerError("invalid", "batchId");
      return db.transaction(async (tx) => {
        const rows = await tx
          .update(transactions)
          .set({ deletedAt: null, deletedBatch: null, updatedAt: sql`now()` })
          .where(eq(transactions.deletedBatch, batchId))
          .returning({ id: transactions.id });
        if (rows.length > 0) {
          await audit(tx, {
            entityType: "transaction_batch",
            entityId: batchId,
            action: "restore_all",
            actor,
            after: { count: rows.length },
          });
        }
        return { count: rows.length };
      });
    },

    async exportRows() {
      const rows = await viewQuery(db)
        .where(isNull(transactions.deletedAt))
        .orderBy(transactions.occurredAt, transactions.id);
      return rows.map(toView);
    },

    async countActive() {
      const [row] = await db
        .select({ n: sql<string>`count(*)` })
        .from(transactions)
        .where(isNull(transactions.deletedAt));
      return Number(row?.n ?? 0);
    },

    async listCategories() {
      return db
        .select({
          id: categories.id,
          slug: categories.slug,
          name: categories.name,
          emoji: categories.emoji,
          kind: categories.kind,
          parentId: categories.parentId,
        })
        .from(categories)
        .where(isNull(categories.archivedAt))
        .orderBy(sql`${categories.parentId} nulls first`, categories.id);
    },

    async summary(bounds) {
      const parent = sql`p`;
      const rows = await db.execute<{
        id: number | null;
        slug: string | null;
        name: string | null;
        emoji: string | null;
        is_transfer: boolean;
        direction: Direction;
        total: string;
        count: string;
      }>(sql`
        select coalesce(${parent}.id, c.id) as id,
               coalesce(${parent}.slug, c.slug) as slug,
               coalesce(${parent}.name, c.name) as name,
               coalesce(${parent}.emoji, c.emoji) as emoji,
               coalesce(c.kind = 'transfer', false) as is_transfer,
               t.direction,
               sum(t.amount_paise) as total,
               count(*) as count
        from ${transactions} t
        left join ${categories} c on c.id = t.category_id
        left join ${categories} ${parent} on ${parent}.id = c.parent_id
        where t.deleted_at is null
          and t.occurred_at >= ${bounds.start.toISOString()}::timestamptz
          and t.occurred_at < ${bounds.end.toISOString()}::timestamptz
        group by 1, 2, 3, 4, 5, 6
      `);

      const side = (direction: Direction): SummarySide => {
        const lines: SummaryLine[] = rows
          .filter((r) => r.direction === direction && !r.is_transfer)
          .map((r) => ({
            category:
              r.id === null
                ? null
                : {
                    id: r.id,
                    slug: r.slug as string,
                    name: r.name as string,
                    emoji: r.emoji as string,
                  },
            totalPaise: sumToPaise(r.total),
            count: Number(r.count),
          }))
          .sort((a, b) => b.totalPaise - a.totalPaise);
        return {
          totalPaise: lines.reduce((s, l) => s + l.totalPaise, 0),
          count: lines.reduce((s, l) => s + l.count, 0),
          byCategory: lines,
        };
      };
      const debit = side("debit");
      const credit = side("credit");
      const transfers = rows.filter((r) => r.is_transfer);
      const moved = {
        totalPaise: transfers.reduce((s, r) => s + sumToPaise(r.total), 0),
        count: transfers.reduce((s, r) => s + Number(r.count), 0),
      };
      return { bounds, debit, credit, moved, count: debit.count + credit.count + moved.count };
    },
  };
}
