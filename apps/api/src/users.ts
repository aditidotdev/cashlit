import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "./db/client";
import { users } from "./db/schema";

/**
 * Who a piece of work is for (D-047). Every module that reads or writes
 * financial rows takes one of these and filters on it in every query.
 *
 * In the API it is `requestUser`: the user the request named, set once per
 * request in app.ts. Scripts and tests pass `asUser(id)`. With no user set,
 * `requestUser` throws, so a query can never run for "everyone".
 */
export type UserScope = () => string;

const current = new AsyncLocalStorage<string>();

/** Runs `fn` (and everything it awaits) as this user. */
export function runAsUser<T>(userId: string, fn: () => T): T {
  return current.run(userId, fn);
}

export const requestUser: UserScope = () => {
  const userId = current.getStore();
  if (userId === undefined) throw new Error("no user in scope");
  return userId;
};

/** A fixed user: for scripts, start-up work and tests. */
export const asUser =
  (userId: string): UserScope =>
  () =>
    userId;

// ---------------------------------------------------------------------------
// The users table
// ---------------------------------------------------------------------------

export interface User {
  id: string;
  telegramId: number | null;
  label: string;
  disabled: boolean;
}

const LABEL = /^[a-z][a-z0-9_-]{0,19}$/;

/** A phone token is only ever stored as this hash. */
export const hashIngestToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

export class UserError extends Error {
  constructor(readonly code: "invalid_label" | "invalid_telegram_id" | "taken" | "not_found") {
    super(code);
    this.name = "UserError";
  }
}

export interface UsersRepo {
  /** An active user's id, or null when unknown or disabled. */
  idForTelegram(telegramId: number): Promise<string | null>;
  /** The active user this phone token belongs to, or null. */
  idForIngestToken(token: string): Promise<string | null>;
  list(): Promise<User[]>;
  byLabel(label: string): Promise<User | null>;
  /** The oldest active user: the owner, who seeds budgets.yaml and bills.yaml. */
  first(): Promise<User | null>;
  add(telegramId: number, label: string): Promise<User>;
  /** Gives the user 0014 made for existing data its Telegram ID. */
  claim(label: string, telegramId: number): Promise<User>;
  /** A new phone token; the old one stops working. Returned once, stored as a hash. */
  newIngestToken(label: string): Promise<string>;
  setDisabled(label: string, disabled: boolean): Promise<User>;
}

type Row = typeof users.$inferSelect;
const toUser = (r: Row): User => ({
  id: r.id,
  telegramId: r.telegramId,
  label: r.label,
  disabled: r.disabledAt !== null,
});

function checkTelegramId(id: number): void {
  if (!Number.isSafeInteger(id) || id <= 0) throw new UserError("invalid_telegram_id");
}

/** Postgres unique_violation. */
const isTaken = (err: unknown) =>
  (err as { code?: string; cause?: { code?: string } })?.cause?.code === "23505" ||
  (err as { code?: string })?.code === "23505";

export function createUsersRepo(db: Db): UsersRepo {
  async function mustGet(label: string): Promise<Row> {
    const [row] = await db.select().from(users).where(eq(users.label, label));
    if (!row) throw new UserError("not_found");
    return row;
  }

  async function update(label: string, set: Partial<typeof users.$inferInsert>): Promise<Row> {
    await mustGet(label);
    try {
      const [row] = await db
        .update(users)
        .set({ ...set, updatedAt: sql`now()` })
        .where(eq(users.label, label))
        .returning();
      if (!row) throw new UserError("not_found");
      return row;
    } catch (err) {
      if (isTaken(err)) throw new UserError("taken");
      throw err;
    }
  }

  return {
    async idForTelegram(telegramId) {
      if (!Number.isSafeInteger(telegramId) || telegramId <= 0) return null;
      const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.telegramId, telegramId), isNull(users.disabledAt)));
      return row?.id ?? null;
    },

    async idForIngestToken(token) {
      const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.ingestTokenHash, hashIngestToken(token)), isNull(users.disabledAt)));
      return row?.id ?? null;
    },

    async list() {
      return (await db.select().from(users).orderBy(asc(users.createdAt))).map(toUser);
    },

    async byLabel(label) {
      const [row] = await db.select().from(users).where(eq(users.label, label));
      return row ? toUser(row) : null;
    },

    async first() {
      const [row] = await db
        .select()
        .from(users)
        .where(isNull(users.disabledAt))
        .orderBy(asc(users.createdAt), asc(users.id))
        .limit(1);
      return row ? toUser(row) : null;
    },

    async add(telegramId, label) {
      checkTelegramId(telegramId);
      if (!LABEL.test(label)) throw new UserError("invalid_label");
      try {
        const [row] = await db.insert(users).values({ telegramId, label }).returning();
        if (!row) throw new Error("user not inserted");
        return toUser(row);
      } catch (err) {
        if (isTaken(err)) throw new UserError("taken");
        throw err;
      }
    },

    async claim(label, telegramId) {
      checkTelegramId(telegramId);
      const row = await mustGet(label);
      if (row.telegramId !== null && row.telegramId !== telegramId) throw new UserError("taken");
      return toUser(await update(label, { telegramId }));
    },

    async newIngestToken(label) {
      const token = randomBytes(32).toString("hex");
      await update(label, { ingestTokenHash: hashIngestToken(token) });
      return token;
    },

    async setDisabled(label, disabled) {
      return toUser(await update(label, { disabledAt: disabled ? new Date() : null }));
    },
  };
}
