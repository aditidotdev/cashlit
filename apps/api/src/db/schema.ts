import { type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  check,
  index,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
const inList = (col: AnyPgColumn, values: readonly string[]): SQL =>
  sql`${col} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;

/** Small key/value table for app-level facts (schema version, etc.). */
export const appMeta = pgTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Reference data, synced from config/ at API start-up (never edited by hand).
// ---------------------------------------------------------------------------

export const CATEGORY_KINDS = ["expense", "income"] as const;

/** Category tree from config/categories.yaml. smallint ids keep Telegram button data short. */
export const categories = pgTable(
  "categories",
  {
    id: smallint("id").primaryKey().generatedAlwaysAsIdentity(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    emoji: text("emoji").notNull(),
    kind: text("kind").notNull(),
    parentId: smallint("parent_id").references((): AnyPgColumn => categories.id),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("categories_kind_check", inList(t.kind, CATEGORY_KINDS)),
    check("categories_not_own_parent", sql`${t.parentId} is null or ${t.parentId} <> ${t.id}`),
  ],
);

export const ACCOUNT_TYPES = ["bank", "cash"] as const;

/** Accounts from config/ledger.yaml. Labels only: never account numbers (D-009). */
export const accounts = pgTable(
  "accounts",
  {
    id: smallint("id").primaryKey().generatedAlwaysAsIdentity(),
    slug: text("slug").notNull().unique(),
    label: text("label").notNull(),
    type: text("type").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check("accounts_type_check", inList(t.type, ACCOUNT_TYPES))],
);

// ---------------------------------------------------------------------------
// Ledger. Columns ending in _enc hold `v1.<iv>.<tag>.<ct>` ciphertext (D-016).
// ---------------------------------------------------------------------------

/** People and merchants. Found by name_hash (keyed HMAC, D-017), never by plaintext. */
export const payees = pgTable("payees", {
  id: uuid("id").primaryKey().defaultRandom(),
  displayNameEnc: text("display_name_enc").notNull(),
  nameHash: text("name_hash").notNull().unique(),
  /** UPI IDs and similar, from Stage 2. Encrypted JSON array. */
  rawIdentifiersEnc: text("raw_identifiers_enc"),
  defaultCategoryId: smallint("default_category_id").references(() => categories.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const directionEnum = pgEnum("txn_direction", ["debit", "credit"]);
export const sourceEnum = pgEnum("txn_source", [
  "sms",
  "email",
  "notification",
  "statement",
  "manual",
]);
export const statusEnum = pgEnum("txn_status", ["confirmed", "unconfirmed"]);

/**
 * One row per money movement. Money is integer paise; times are UTC.
 * Rows are never deleted: deleted_at marks a soft delete (a trigger blocks DELETE).
 */
export const transactions = pgTable(
  "transactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    direction: directionEnum("direction").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    accountId: smallint("account_id")
      .notNull()
      .references(() => accounts.id),
    payeeId: uuid("payee_id").references(() => payees.id),
    /** null = not categorised yet. */
    categoryId: smallint("category_id").references(() => categories.id),
    /** Checked against config/ledger.yaml by the API (methods live in config, not here). */
    paymentMethod: text("payment_method").notNull(),
    source: sourceEnum("source").notNull(),
    /** Bank reference (UTR/RRN), from Stage 2. */
    refNo: text("ref_no"),
    /** Idempotency key from the sender, e.g. `tg:<chat>:<message>`. Same key → same row. */
    clientRef: text("client_ref").unique(),
    status: statusEnum("status").notNull(),
    noteEnc: text("note_enc"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /** Set by delete-all, so its undo restores exactly that batch. */
    deletedBatch: uuid("deleted_batch"),
  },
  (t) => [
    check("transactions_amount_positive", sql`${t.amountPaise} > 0`),
    check(
      "transactions_batch_needs_deleted_at",
      sql`${t.deletedBatch} is null or ${t.deletedAt} is not null`,
    ),
    index("transactions_occurred_at_active_idx")
      .on(t.occurredAt)
      .where(sql`${t.deletedAt} is null`),
    index("transactions_category_idx").on(t.categoryId),
    index("transactions_payee_idx").on(t.payeeId),
    index("transactions_deleted_batch_idx")
      .on(t.deletedBatch)
      .where(sql`${t.deletedBatch} is not null`),
  ],
);

export const AUDIT_ACTIONS = [
  "create",
  "update",
  "delete",
  "restore",
  "delete_all",
  "restore_all",
] as const;
export const AUDIT_ACTORS = ["bot", "api", "dashboard", "script", "system"] as const;

/**
 * Append-only history of every change to a financial record (a trigger blocks
 * UPDATE and DELETE). before/after keep ciphertext for encrypted fields.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    entityType: text("entity_type").notNull(),
    /** uuid or numeric id as text; for delete_all/restore_all, the batch id. */
    entityId: text("entity_id").notNull(),
    action: text("action").notNull(),
    actor: text("actor").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("audit_log_action_check", inList(t.action, AUDIT_ACTIONS)),
    check("audit_log_actor_check", inList(t.actor, AUDIT_ACTORS)),
    index("audit_log_entity_idx").on(t.entityType, t.entityId),
  ],
);

/** Encrypted per-user settings (e.g. the export email). */
export const userSettings = pgTable("user_settings", {
  key: text("key").primaryKey(),
  valueEnc: text("value_enc").notNull(),
  updatedAt: updatedAt(),
});
