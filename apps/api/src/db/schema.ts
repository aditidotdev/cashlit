import { type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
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

/** transfer: money moved between own pockets (cash withdrawal), never spending or income. */
export const CATEGORY_KINDS = ["expense", "income", "transfer"] as const;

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
  /**
   * The payee a screenshot named for the same UPI payment (D-044). The bank writes
   * the name differently, so without this link they would be strangers.
   */
  sameAsId: uuid("same_as_id").references((): AnyPgColumn => payees.id),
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
  "screenshot",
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
    index("transactions_ref_no_idx").on(t.refNo).where(sql`${t.refNo} is not null`),
    index("transactions_deleted_batch_idx")
      .on(t.deletedBatch)
      .where(sql`${t.deletedBatch} is not null`),
  ],
);

/**
 * One payment over several categories (D-037): its parts add up to its amount,
 * and the entry itself then has no category. A deferred trigger enforces both.
 * No rows = not split. Replaced parts are soft-deleted.
 */
export const transactionParts = pgTable(
  "transaction_parts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transactions.id),
    /** 1..n in the order typed. */
    position: smallint("position").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    /** null = not categorised yet. */
    categoryId: smallint("category_id").references(() => categories.id),
    /** What the owner called the part ("makeup"). */
    noteEnc: text("note_enc"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    check("transaction_parts_amount_positive", sql`${t.amountPaise} > 0`),
    check("transaction_parts_position_positive", sql`${t.position} > 0`),
    uniqueIndex("transaction_parts_active_position_idx")
      .on(t.transactionId, t.position)
      .where(sql`${t.deletedAt} is null`),
    index("transaction_parts_category_idx").on(t.categoryId),
  ],
);

/** What a category chosen by code was based on (D-044). */
export const GUESS_METHODS = ["note", "payee", "merchant"] as const;
/** open: the owner hasn't said anything about it. */
export const GUESS_OUTCOMES = ["open", "confirmed", "corrected"] as const;

/**
 * Entries whose category was chosen by code, at most once per entry. Keeps the
 * owner's answers apart from the code's own, so it never learns from itself.
 */
export const categoryGuesses = pgTable(
  "category_guesses",
  {
    transactionId: uuid("transaction_id")
      .primaryKey()
      .references(() => transactions.id),
    method: text("method").notNull(),
    /** What was guessed, also after a correction. */
    categoryId: smallint("category_id")
      .notNull()
      .references(() => categories.id),
    outcome: text("outcome").notNull().default("open"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("category_guesses_method_check", inList(t.method, GUESS_METHODS)),
    check("category_guesses_outcome_check", inList(t.outcome, GUESS_OUTCOMES)),
  ],
);

export const AUDIT_ACTIONS = [
  "create",
  "update",
  "delete",
  "restore",
  "delete_all",
  "restore_all",
  "import",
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

// ---------------------------------------------------------------------------
// Bank statements (Stage 2A, D-030). The statement is the source of truth: each
// bank line exists here once, linked to the one ledger entry it stands for.
// ---------------------------------------------------------------------------

/** One imported file. Says which days are covered. The file itself is not kept. */
export const statementImports = pgTable(
  "statement_imports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: smallint("account_id")
      .notNull()
      .references(() => accounts.id),
    /** Last 4 digits only, to refuse a file from another account. */
    accountLast4Enc: text("account_last4_enc").notNull(),
    /** Calendar days in India, both included. */
    periodStart: date("period_start").notNull(),
    periodEnd: date("period_end").notNull(),
    /** The file was made on its last day, so that day may have more lines later. */
    lastDayPartial: boolean("last_day_partial").notNull(),
    openingPaiseEnc: text("opening_paise_enc").notNull(),
    closingPaiseEnc: text("closing_paise_enc").notNull(),
    lineCount: integer("line_count").notNull(),
    newLineCount: integer("new_line_count").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("statement_imports_period_order", sql`${t.periodStart} <= ${t.periodEnd}`),
    check(
      "statement_imports_counts",
      sql`${t.newLineCount} >= 0 and ${t.newLineCount} <= ${t.lineCount}`,
    ),
    index("statement_imports_account_period_idx").on(t.accountId, t.periodEnd),
  ],
);

/**
 * matched: linked to an entry that was already in the ledger.
 * added: the entry was created from this line.
 * held: might be an entry we have; waiting for the owner's answer, not in totals yet.
 */
export const LINE_STATES = ["matched", "added", "held"] as const;

export const statementLines = pgTable(
  "statement_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The import that first brought this line. */
    importId: uuid("import_id")
      .notNull()
      .references(() => statementImports.id),
    accountId: smallint("account_id")
      .notNull()
      .references(() => accounts.id),
    /** Keyed hash of the line. The same bank line always gives the same key. */
    lineKey: text("line_key").notNull().unique(),
    txnDate: date("txn_date").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    direction: directionEnum("direction").notNull(),
    refNo: text("ref_no"),
    /** Before the owner started logging: kept, but never asked about. */
    isHistory: boolean("is_history").notNull(),
    state: text("state").notNull(),
    /** One entry can stand for one bank line only. */
    transactionId: uuid("transaction_id")
      .unique()
      .references(() => transactions.id),
    /** Payee, note etc. as encrypted JSON, only while held (an entry may still be made from it). */
    heldDetailsEnc: text("held_details_enc"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("statement_lines_state_check", inList(t.state, LINE_STATES)),
    check("statement_lines_amount_positive", sql`${t.amountPaise} > 0`),
    check(
      "statement_lines_held_unlinked",
      sql`(${t.state} = 'held') = (${t.transactionId} is null)`,
    ),
    check(
      "statement_lines_held_details",
      sql`(${t.state} = 'held') = (${t.heldDetailsEnc} is not null)`,
    ),
    index("statement_lines_account_date_idx").on(t.accountId, t.txnDate),
    index("statement_lines_import_idx").on(t.importId),
  ],
);

/**
 * confirm_match: is this bank line the same payment as this entry?
 * not_in_statement: an entry the bank doesn't show.
 */
export const REVIEW_KINDS = ["confirm_match", "not_in_statement"] as const;
/** obsolete: settled without an answer, e.g. the entry was undone or matched later. */
export const REVIEW_RESOLUTIONS = [
  "same",
  "separate",
  "cash",
  "duplicate",
  "keep",
  "obsolete",
] as const;

/** Questions for the owner, answered one by one in /review. */
export const reviewItems = pgTable(
  "review_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transactions.id),
    lineId: uuid("line_id").references(() => statementLines.id),
    resolution: text("resolution"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    check("review_items_kind_check", inList(t.kind, REVIEW_KINDS)),
    check(
      "review_items_line_check",
      sql`(${t.kind} = 'confirm_match') = (${t.lineId} is not null)`,
    ),
    check(
      "review_items_resolution_check",
      sql`${t.resolution} is null
        or ${t.resolution} = 'obsolete'
        or (${t.kind} = 'confirm_match' and ${t.resolution} in ('same', 'separate'))
        or (${t.kind} = 'not_in_statement' and ${t.resolution} in ('cash', 'duplicate', 'keep'))`,
    ),
    check(
      "review_items_resolved_together",
      sql`(${t.resolution} is null) = (${t.resolvedAt} is null)`,
    ),
    // At most one open question per entry and per bank line.
    uniqueIndex("review_items_open_transaction_idx")
      .on(t.transactionId)
      .where(sql`${t.resolvedAt} is null`),
    uniqueIndex("review_items_open_line_idx")
      .on(t.lineId)
      .where(sql`${t.resolvedAt} is null and ${t.lineId} is not null`),
  ],
);

/** dismissed: the owner has dealt with it. retried: the same image was read later. */
export const ISSUE_RESOLUTIONS = ["dismissed", "retried"] as const;

/**
 * Something that arrived but couldn't be read safely, so no entry was made from
 * it (D-041). Only the fields that were read are kept, never the image or its text.
 */
export const ingestionIssues = pgTable(
  "ingestion_issues",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: sourceEnum("source").notNull(),
    /** A fixed code such as "no_reference". */
    reason: text("reason").notNull(),
    /** Keyed hash of the image, to recognise the same one again. */
    contentKey: text("content_key").notNull(),
    /** The fields that could be read, as encrypted JSON. */
    fieldsEnc: text("fields_enc").notNull(),
    resolution: text("resolution"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "ingestion_issues_resolution_check",
      sql`${t.resolution} is null or ${inList(t.resolution, ISSUE_RESOLUTIONS)}`,
    ),
    check(
      "ingestion_issues_resolved_together",
      sql`(${t.resolution} is null) = (${t.resolvedAt} is null)`,
    ),
    uniqueIndex("ingestion_issues_open_content_idx")
      .on(t.contentKey)
      .where(sql`${t.resolvedAt} is null`),
  ],
);

/**
 * Messages the bot should send on its own. The unique dedupe_key is what stops
 * the same reminder going out twice. Payload: ids, dates and counts only.
 */
export const notifications = pgTable("notifications", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  kind: text("kind").notNull(),
  dedupeKey: text("dedupe_key").notNull().unique(),
  payload: jsonb("payload").notNull().default({}),
  createdAt: createdAt(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
});

/** Encrypted per-user settings (e.g. the export email). */
export const userSettings = pgTable("user_settings", {
  key: text("key").primaryKey(),
  valueEnc: text("value_enc").notNull(),
  updatedAt: updatedAt(),
});
