import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { type AppConfig, flattenCategories } from "../config";
import type { Db } from "../db/client";
import { accounts, auditLog, categories, transactionParts, transactions } from "../db/schema";

export interface SyncCounts {
  inserted: number;
  updated: number;
  archived: number;
}

export interface SyncResult {
  categories: SyncCounts;
  accounts: SyncCounts;
  /** Entries moved from a removed category to its replacement. */
  movedEntries: number;
}

/** `xmax = 0` is true for a freshly inserted row and false for an updated one (Postgres). */
const wasInserted = sql<boolean>`(xmax = 0)`;

function tally(rows: { inserted: boolean }[]): Pick<SyncCounts, "inserted" | "updated"> {
  const inserted = rows.filter((r) => r.inserted).length;
  return { inserted, updated: rows.length - inserted };
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Moves entries, and parts of split ones, out of removed categories (D-038).
 * Undone entries move too, so restoring one can't bring an old category back.
 * Every moved entry gets an audit row. Does nothing once all are moved.
 */
async function moveEntries(tx: Tx, moved: Record<string, string>): Promise<number> {
  const pairs = Object.entries(moved);
  if (pairs.length === 0) return 0;
  const rows = await tx
    .select({ id: categories.id, slug: categories.slug, kind: categories.kind })
    .from(categories)
    .where(inArray(categories.slug, pairs.flat()));
  const bySlug = new Map(rows.map((r) => [r.slug, r]));

  const newIds = new Map<number, number>();
  for (const [fromSlug, toSlug] of pairs) {
    const from = bySlug.get(fromSlug);
    if (!from) continue; // never existed in this database
    const to = bySlug.get(toSlug);
    if (!to) throw new Error(`category "${toSlug}" was not synced`);
    // Another kind would change what counts as spent or received.
    if (from.kind !== to.kind) {
      throw new Error(`can't move "${fromSlug}" to "${toSlug}": ${from.kind} is not ${to.kind}`);
    }
    newIds.set(from.id, to.id);
  }
  if (newIds.size === 0) return 0;
  const oldIds = [...newIds.keys()];

  const whole = await tx
    .select({ id: transactions.id })
    .from(transactions)
    .where(inArray(transactions.categoryId, oldIds));
  const split = await tx
    .selectDistinct({ id: transactionParts.transactionId })
    .from(transactionParts)
    .where(and(inArray(transactionParts.categoryId, oldIds), isNull(transactionParts.deletedAt)));
  const ids = [...new Set([...whole, ...split].map((r) => r.id))];

  for (const id of ids) {
    const activeParts = () =>
      tx
        .select()
        .from(transactionParts)
        .where(and(eq(transactionParts.transactionId, id), isNull(transactionParts.deletedAt)))
        .orderBy(asc(transactionParts.position));
    const [before] = await tx
      .select()
      .from(transactions)
      .where(eq(transactions.id, id))
      .for("update");
    if (!before) throw new Error("an entry vanished while it was being moved");
    const partsBefore = await activeParts();
    for (const part of partsBefore) {
      const categoryId = part.categoryId === null ? undefined : newIds.get(part.categoryId);
      if (categoryId === undefined) continue;
      await tx
        .update(transactionParts)
        .set({ categoryId, updatedAt: sql`now()` })
        .where(eq(transactionParts.id, part.id));
    }
    const categoryId =
      before.categoryId === null ? null : (newIds.get(before.categoryId) ?? before.categoryId);
    const [after] = await tx
      .update(transactions)
      .set({ categoryId, updatedAt: sql`now()` })
      .where(eq(transactions.id, id))
      .returning();
    const isSplit = partsBefore.length > 0;
    await tx.insert(auditLog).values({
      // Category moves cover every user's entries; each change is logged as its owner's.
      userId: before.userId,
      entityType: "transaction",
      entityId: id,
      action: "update",
      actor: "system",
      before: isSplit ? { ...before, parts: partsBefore } : before,
      after: isSplit ? { ...after, parts: await activeParts() } : after,
    });
  }
  return ids.length;
}

/**
 * Makes the categories and accounts tables match config/. Runs in one
 * transaction at API start-up. Rows are matched by slug; unchanged rows are not
 * touched; slugs gone from config are archived (never deleted) and come back
 * if they reappear. Entries in a removed category move to the one config names
 * for it. Safe to run any number of times.
 */
export async function syncReferenceData(db: Db, config: AppConfig): Promise<SyncResult> {
  const flat = flattenCategories(config.categories);
  const parents = flat.filter((c) => c.parentSlug === null);
  const children = flat.filter((c) => c.parentSlug !== null);

  return db.transaction(async (tx) => {
    const upsertCategories = (rows: (typeof categories.$inferInsert)[]) =>
      tx
        .insert(categories)
        .values(rows)
        .onConflictDoUpdate({
          target: categories.slug,
          set: {
            name: sql`excluded.name`,
            emoji: sql`excluded.emoji`,
            kind: sql`excluded.kind`,
            parentId: sql`excluded.parent_id`,
            archivedAt: sql`null`,
            updatedAt: sql`now()`,
          },
          // Only touch rows that actually differ, so a no-op sync changes nothing.
          setWhere: sql`(${categories.name}, ${categories.emoji}, ${categories.kind}, ${categories.parentId}, ${categories.archivedAt})
            is distinct from (excluded.name, excluded.emoji, excluded.kind, excluded.parent_id, null::timestamptz)`,
        })
        .returning({ id: categories.id, slug: categories.slug, inserted: wasInserted });

    // Parents first, so children can point at their ids.
    const parentRows = await upsertCategories(
      parents.map((c) => ({
        slug: c.slug,
        name: c.name,
        emoji: c.emoji,
        kind: c.kind,
        parentId: null,
      })),
    );
    const parentIds = new Map(
      (
        await tx
          .select({ id: categories.id, slug: categories.slug })
          .from(categories)
          .where(
            inArray(
              categories.slug,
              parents.map((p) => p.slug),
            ),
          )
      ).map((r) => [r.slug, r.id]),
    );
    const childRows =
      children.length === 0
        ? []
        : await upsertCategories(
            children.map((c) => {
              const parentId = parentIds.get(c.parentSlug as string);
              if (parentId === undefined) throw new Error(`parent of "${c.slug}" was not synced`);
              return { slug: c.slug, name: c.name, emoji: c.emoji, kind: c.kind, parentId };
            }),
          );

    const archivedCategories = await tx
      .update(categories)
      .set({ archivedAt: sql`now()`, updatedAt: sql`now()` })
      .where(
        and(
          notInArray(
            categories.slug,
            flat.map((c) => c.slug),
          ),
          isNull(categories.archivedAt),
        ),
      )
      .returning({ id: categories.id });

    const movedEntries = await moveEntries(tx, config.categories.moved);

    const accountRows = await tx
      .insert(accounts)
      .values(config.ledger.accounts.map((a) => ({ slug: a.slug, label: a.label, type: a.type })))
      .onConflictDoUpdate({
        target: accounts.slug,
        set: {
          label: sql`excluded.label`,
          type: sql`excluded.type`,
          archivedAt: sql`null`,
          updatedAt: sql`now()`,
        },
        setWhere: sql`(${accounts.label}, ${accounts.type}, ${accounts.archivedAt})
          is distinct from (excluded.label, excluded.type, null::timestamptz)`,
      })
      .returning({ inserted: wasInserted });

    const archivedAccounts = await tx
      .update(accounts)
      .set({ archivedAt: sql`now()`, updatedAt: sql`now()` })
      .where(
        and(
          notInArray(
            accounts.slug,
            config.ledger.accounts.map((a) => a.slug),
          ),
          isNull(accounts.archivedAt),
        ),
      )
      .returning({ id: accounts.id });

    return {
      categories: { ...tally([...parentRows, ...childRows]), archived: archivedCategories.length },
      accounts: { ...tally(accountRows), archived: archivedAccounts.length },
      movedEntries,
    };
  });
}
