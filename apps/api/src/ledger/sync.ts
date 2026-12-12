import { and, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { type AppConfig, flattenCategories } from "../config";
import type { Db } from "../db/client";
import { accounts, categories } from "../db/schema";

export interface SyncCounts {
  inserted: number;
  updated: number;
  archived: number;
}

export interface SyncResult {
  categories: SyncCounts;
  accounts: SyncCounts;
}

/** `xmax = 0` is true for a freshly inserted row and false for an updated one (Postgres). */
const wasInserted = sql<boolean>`(xmax = 0)`;

function tally(rows: { inserted: boolean }[]): Pick<SyncCounts, "inserted" | "updated"> {
  const inserted = rows.filter((r) => r.inserted).length;
  return { inserted, updated: rows.length - inserted };
}

/**
 * Makes the categories and accounts tables match config/. Runs in one
 * transaction at API start-up. Rows are matched by slug; unchanged rows are not
 * touched; slugs gone from config are archived (never deleted) and come back
 * if they reappear. Safe to run any number of times.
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
    };
  });
}
