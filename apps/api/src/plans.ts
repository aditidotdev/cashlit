import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import type { AppConfig } from "./config";
import type { FieldCipher } from "./crypto";
import type { Db } from "./db/client";
import { auditLog, bills, budgets, categories } from "./db/schema";
import { type Actor, LedgerError } from "./ledger/repo";
import type { UserScope } from "./users";

/**
 * Budgets and bills, set by the owner in the chat (D-046). Stored in the
 * database so the bot can change them; the YAML files only seed an empty table once.
 * Bill names are the owner's own words, so they are encrypted like notes.
 */

export const BILL_NAME_PURPOSE = "bills.name";
const MAX_NAME_CHARS = 40;
const MAX_NOTICE_DAYS = 20;

export interface Budget {
  category: { id: number; slug: string; name: string; emoji: string };
  amountPaise: number;
}

export interface Bill {
  id: string;
  name: string;
  /** 1-31; 31 means the last day in shorter months. */
  day: number;
  noticeDays: number;
  amountPaise: number | null;
  /** 1-12, sorted; null = every month. */
  months: number[] | null;
}

export type NewBill = Omit<Bill, "id">;
export type BillPatch = Partial<NewBill>;

export interface PlansRepo {
  /** Budgets of categories still in use, in the order of the category list. */
  listBudgets(): Promise<Budget[]>;
  /** Adds or changes one. Only top-level spending categories have a budget. */
  setBudget(categoryId: number, amountPaise: number, actor: Actor): Promise<Budget>;
  /** false if there was none. */
  removeBudget(categoryId: number, actor: Actor): Promise<boolean>;
  listBills(): Promise<Bill[]>;
  addBill(bill: NewBill, actor: Actor): Promise<Bill>;
  updateBill(id: string, patch: BillPatch, actor: Actor): Promise<Bill>;
  removeBill(id: string, actor: Actor): Promise<Bill>;
  restoreBill(id: string, actor: Actor): Promise<Bill>;
  /**
   * Copies budgets.yaml and bills.yaml into tables that have never had a row.
   * After that the database is the only source, and the files are ignored.
   */
  importFromFiles(): Promise<{ budgets: number; bills: number }>;
}

type BillRow = typeof bills.$inferSelect;

/** `user`'s budgets and bills only (D-047). */
export function createPlansRepo(
  db: Db,
  cipher: FieldCipher,
  config: AppConfig,
  user: UserScope,
): PlansRepo {
  const maxPaise = config.ledger.limits.max_amount_paise;
  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
  type Executor = Db | Tx;

  const audit = (
    ex: Executor,
    entityType: "budget" | "bill",
    entityId: string,
    action: (typeof auditLog.$inferInsert)["action"],
    actor: Actor,
    before: unknown,
    after: unknown,
  ) =>
    ex.insert(auditLog).values({
      userId: user(),
      entityType,
      entityId,
      action,
      actor,
      before: before ?? null,
      after: after ?? null,
    });

  function checkAmount(paise: number, field: string): void {
    if (!Number.isSafeInteger(paise) || paise <= 0 || paise > maxPaise)
      throw new LedgerError("invalid", field);
  }

  /** Trimmed and checked, months sorted and without repeats. */
  function cleanBill<T extends BillPatch>(bill: T): T {
    const out = { ...bill };
    if (out.name !== undefined) {
      out.name = out.name.trim();
      // Six digits in a row look like an account or card number, which never goes to the chat.
      if (out.name.length === 0 || out.name.length > MAX_NAME_CHARS || /\d{6,}/.test(out.name))
        throw new LedgerError("invalid", "name");
    }
    if (out.day !== undefined && !(Number.isInteger(out.day) && out.day >= 1 && out.day <= 31))
      throw new LedgerError("invalid", "day");
    if (
      out.noticeDays !== undefined &&
      !(
        Number.isInteger(out.noticeDays) &&
        out.noticeDays >= 0 &&
        out.noticeDays <= MAX_NOTICE_DAYS
      )
    )
      throw new LedgerError("invalid", "noticeDays");
    if (out.amountPaise != null) checkAmount(out.amountPaise, "amountPaise");
    if (out.months != null) {
      const months = [...new Set(out.months)].sort((a, b) => a - b);
      if (months.length === 0 || months.some((m) => !Number.isInteger(m) || m < 1 || m > 12))
        throw new LedgerError("invalid", "months");
      // Every month is the same as no list.
      out.months = months.length === 12 ? null : months;
    }
    return out;
  }

  const toBill = (row: BillRow): Bill => ({
    id: row.id,
    name: cipher.decrypt(row.nameEnc, BILL_NAME_PURPOSE),
    day: row.day,
    noticeDays: row.noticeDays,
    amountPaise: row.amountPaise,
    months: row.months,
  });

  async function budgetCategory(ex: Executor, categoryId: number) {
    const [cat] = await ex.select().from(categories).where(eq(categories.id, categoryId));
    if (!cat || cat.archivedAt || cat.kind !== "expense" || cat.parentId !== null)
      throw new LedgerError("invalid", "categoryId");
    return cat;
  }

  async function lockBill(tx: Tx, id: string): Promise<BillRow> {
    const [row] = await tx
      .select()
      .from(bills)
      .where(and(eq(bills.userId, user()), eq(bills.id, id)))
      .for("update");
    if (!row) throw new LedgerError("not_found");
    return row;
  }

  async function changeBill(
    id: string,
    action: "update" | "delete" | "restore",
    actor: Actor,
    set: (row: BillRow) => Record<string, unknown> | null,
  ): Promise<Bill> {
    return db.transaction(async (tx) => {
      const before = await lockBill(tx, id);
      const changes = set(before);
      if (changes === null) return toBill(before);
      const [after] = await tx
        .update(bills)
        .set({ ...changes, updatedAt: sql`now()` })
        .where(and(eq(bills.userId, user()), eq(bills.id, id)))
        .returning();
      await audit(tx, "bill", id, action, actor, before, after);
      return toBill(after as BillRow);
    });
  }

  async function insertBill(ex: Executor, input: NewBill, actor: Actor): Promise<Bill> {
    const bill = cleanBill(input);
    const [row] = await ex
      .insert(bills)
      .values({
        userId: user(),
        nameEnc: cipher.encrypt(bill.name, BILL_NAME_PURPOSE),
        day: bill.day,
        noticeDays: bill.noticeDays,
        amountPaise: bill.amountPaise,
        months: bill.months,
      })
      .returning();
    const created = row as BillRow;
    await audit(ex, "bill", created.id, "create", actor, null, created);
    return toBill(created);
  }

  async function upsertBudget(
    ex: Executor,
    categoryId: number,
    amountPaise: number,
    actor: Actor,
  ): Promise<void> {
    const [before] = await ex
      .select()
      .from(budgets)
      .where(and(eq(budgets.userId, user()), eq(budgets.categoryId, categoryId)))
      .for("update");
    const [after] = await ex
      .insert(budgets)
      .values({ userId: user(), categoryId, amountPaise })
      .onConflictDoUpdate({
        target: [budgets.userId, budgets.categoryId],
        set: { amountPaise, deletedAt: null, updatedAt: sql`now()` },
      })
      .returning();
    const action = !before ? "create" : before.deletedAt ? "restore" : "update";
    await audit(ex, "budget", String(categoryId), action, actor, before, after);
  }

  return {
    async listBudgets() {
      const rows = await db
        .select({
          id: categories.id,
          slug: categories.slug,
          name: categories.name,
          emoji: categories.emoji,
          amountPaise: budgets.amountPaise,
        })
        .from(budgets)
        .innerJoin(categories, eq(categories.id, budgets.categoryId))
        .where(
          and(eq(budgets.userId, user()), isNull(budgets.deletedAt), isNull(categories.archivedAt)),
        )
        .orderBy(asc(categories.id));
      return rows.map(({ amountPaise, ...category }) => ({ category, amountPaise }));
    },

    async setBudget(categoryId, amountPaise, actor) {
      checkAmount(amountPaise, "amountPaise");
      return db.transaction(async (tx) => {
        const cat = await budgetCategory(tx, categoryId);
        await upsertBudget(tx, categoryId, amountPaise, actor);
        return {
          category: { id: cat.id, slug: cat.slug, name: cat.name, emoji: cat.emoji },
          amountPaise,
        };
      });
    },

    async removeBudget(categoryId, actor) {
      return db.transaction(async (tx) => {
        const [before] = await tx
          .select()
          .from(budgets)
          .where(and(eq(budgets.userId, user()), eq(budgets.categoryId, categoryId)))
          .for("update");
        if (!before || before.deletedAt) return false;
        const [after] = await tx
          .update(budgets)
          .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
          .where(and(eq(budgets.userId, user()), eq(budgets.categoryId, categoryId)))
          .returning();
        await audit(tx, "budget", String(categoryId), "delete", actor, before, after);
        return true;
      });
    },

    async listBills() {
      const rows = await db
        .select()
        .from(bills)
        .where(and(eq(bills.userId, user()), isNull(bills.deletedAt)))
        .orderBy(asc(bills.day), asc(bills.createdAt));
      return rows.map(toBill);
    },

    addBill: (bill, actor) => db.transaction((tx) => insertBill(tx, bill, actor)),

    updateBill(id, input, actor) {
      const patch = cleanBill(input);
      return changeBill(id, "update", actor, (row) => {
        if (row.deletedAt) throw new LedgerError("deleted");
        return {
          ...(patch.name !== undefined && {
            nameEnc: cipher.encrypt(patch.name, BILL_NAME_PURPOSE),
          }),
          ...(patch.day !== undefined && { day: patch.day }),
          ...(patch.noticeDays !== undefined && { noticeDays: patch.noticeDays }),
          ...(patch.amountPaise !== undefined && { amountPaise: patch.amountPaise }),
          ...(patch.months !== undefined && { months: patch.months }),
        };
      });
    },

    removeBill: (id, actor) =>
      changeBill(id, "delete", actor, (row) => (row.deletedAt ? null : { deletedAt: sql`now()` })),

    restoreBill: (id, actor) =>
      changeBill(id, "restore", actor, (row) => (row.deletedAt ? { deletedAt: null } : null)),

    async importFromFiles() {
      return db.transaction(async (tx) => {
        // One import at a time, even if two APIs start together.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext('cashlit.plans_import'), hashtext(${user()}))`,
        );
        const imported = { budgets: 0, bills: 0 };
        const [budgetRows] = await tx
          .select({ n: count() })
          .from(budgets)
          .where(eq(budgets.userId, user()));
        if (budgetRows?.n === 0) {
          const ids = new Map(
            (await tx.select().from(categories)).map((c) => [c.slug, c.id] as const),
          );
          for (const [slug, paise] of Object.entries(config.budgets.monthly_paise)) {
            const id = ids.get(slug);
            if (id === undefined) continue;
            await budgetCategory(tx, id);
            checkAmount(paise, "amountPaise");
            await upsertBudget(tx, id, paise, "system");
            imported.budgets++;
          }
        }
        const [billRows] = await tx
          .select({ n: count() })
          .from(bills)
          .where(eq(bills.userId, user()));
        if (billRows?.n === 0) {
          for (const b of Object.values(config.bills.bills)) {
            await insertBill(
              tx,
              {
                name: b.name,
                day: b.day,
                noticeDays: b.notice_days,
                amountPaise: b.amount_paise ?? null,
                months: b.months ?? null,
              },
              "system",
            );
            imported.bills++;
          }
        }
        return imported;
      });
    },
  };
}
