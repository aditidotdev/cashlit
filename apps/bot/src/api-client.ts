import { z } from "zod";
import { currentTelegramUser } from "./user";

// ---------------------------------------------------------------------------
// Response shapes (checked with zod: the bot trusts nothing it receives)
// ---------------------------------------------------------------------------

const statusSchema = z.object({
  status: z.literal("ok"),
  db: z.literal("ok"),
  schemaVersion: z.string().nullable(),
  dbTimeUtc: z.string(),
});
export type ApiStatus = z.infer<typeof statusSchema>;

const categorySchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  name: z.string(),
  emoji: z.string(),
  kind: z.enum(["expense", "income", "transfer"]),
  parentId: z.number().int().nullable(),
});
export type Category = z.infer<typeof categorySchema>;

const partSchema = z.object({
  position: z.number().int(),
  amount: z.string(),
  category: categorySchema.nullable(),
  /** Always typed by the owner in this chat, never the bank's text. */
  label: z.string().nullable(),
});
export type Part = z.infer<typeof partSchema>;

const apiTransactionSchema = z.object({
  id: z.string(),
  amountPaise: z.number().int(),
  amount: z.string(),
  direction: z.enum(["debit", "credit"]),
  occurredAt: z.string(),
  paymentMethod: z.string(),
  account: z.object({ slug: z.string(), label: z.string() }),
  category: categorySchema.nullable(),
  /** Empty unless the payment is split over categories; then category is null. */
  parts: z.array(partSchema),
  payeeName: z.string().nullable(),
  payeeFromBank: z.boolean(),
  note: z.string().nullable(),
  source: z.enum(["manual", "statement", "screenshot", "sms", "email", "notification"]),
  status: z.enum(["confirmed", "unconfirmed"]),
  deleted: z.boolean(),
});

/**
 * Telegram keeps chats on its servers, so what the bank or a screenshot says about
 * people is dropped here, on arrival: no message can show it by mistake. What the owner
 * typed in this chat stays.
 */
const transactionSchema = apiTransactionSchema.transform(({ payeeFromBank, ...t }) => ({
  ...t,
  payeeName: payeeFromBank || t.source !== "manual" ? null : t.payeeName,
  note: t.source !== "manual" ? null : t.note,
}));
export type Transaction = z.infer<typeof transactionSchema>;

/** Something in this entry still has no category. */
export const needsCategory = (t: Transaction): boolean =>
  t.parts.length > 0 ? t.parts.some((p) => p.category === null) : t.category === null;

/** The category was chosen by code, and the owner hasn't checked it. */
export const isGuess = (t: Transaction): boolean =>
  t.category !== null && t.status === "unconfirmed";

const savedSchema = z.object({
  created: z.boolean(),
  needsCategory: z.boolean(),
  transaction: transactionSchema,
});
const unparseableSchema = z.object({
  error: z.literal("unparseable"),
  reason: z.string(),
  /** What the parts add up to, and what they should. */
  sums: z.object({ parts: z.string(), total: z.string() }).optional(),
});
export type Unparseable = { kind: "unparseable" } & Omit<
  z.infer<typeof unparseableSchema>,
  "error"
>;
const errorBodySchema = z.object({ error: z.string(), field: z.string().optional() });
const oneSchema = z.object({ transaction: transactionSchema });
const changedSchema = z.object({ changed: z.boolean(), transaction: transactionSchema });
const categoriesSchema = z.object({ categories: z.array(categorySchema) });

const summaryLineSchema = z.object({
  category: z
    .object({ id: z.number().int(), slug: z.string(), name: z.string(), emoji: z.string() })
    .nullable(),
  totalPaise: z.number().int(),
  total: z.string(),
  count: z.number().int(),
});
const summarySideSchema = z.object({
  totalPaise: z.number().int(),
  total: z.string(),
  count: z.number().int(),
  byCategory: z.array(summaryLineSchema),
});
const summarySchema = z.object({
  period: z.enum(["today", "week", "month"]),
  firstDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  lastDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  debit: summarySideSchema,
  credit: summarySideSchema,
  moved: z.object({ totalPaise: z.number().int(), total: z.string(), count: z.number().int() }),
  count: z.number().int(),
});
export type Summary = z.infer<typeof summarySchema>;

const exportEmailSchema = z.object({ email: z.string().nullable() });
const savedEmailSchema = z.object({ email: z.string() });
const exportSentSchema = z.object({ rows: z.number().int(), to: z.string() });
const countSchema = z.object({ count: z.number().int() });
const deletedAllSchema = z.object({ batchId: z.string(), count: z.number().int() });

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const REVIEW_ANSWERS = ["same", "separate", "cash", "duplicate", "keep"] as const;
export type ReviewAnswer = (typeof REVIEW_ANSWERS)[number];

/** A screenshot that couldn't be read. The API sends no names or notes with it. */
const unreadSchema = z.object({
  /** A code; messages.ts has the words. */
  reason: z.string(),
  amount: z.string().nullable(),
  occurredAt: z.string().nullable(),
});
export type UnreadScreenshot = z.infer<typeof unreadSchema>;

const reviewCardSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("confirm_match"),
    id: z.string(),
    line: z.object({ date: DAY, direction: z.enum(["debit", "credit"]), amount: z.string() }),
    transaction: transactionSchema,
  }),
  z.object({
    type: z.literal("not_in_statement"),
    id: z.string(),
    transaction: transactionSchema,
  }),
  unreadSchema.extend({
    type: z.literal("unread_screenshot"),
    id: z.string(),
    sharedAt: z.string(),
  }),
  z.object({ type: z.literal("needs_category"), transaction: transactionSchema }),
  z.object({ type: z.literal("check_category"), transaction: transactionSchema }),
]);
export type ReviewCard = z.infer<typeof reviewCardSchema>;
const nextReviewSchema = z.object({
  remaining: z.number().int(),
  card: reviewCardSchema.nullable(),
});
export type NextReview = z.infer<typeof nextReviewSchema>;

const tallySchema = z.object({ count: z.number().int(), total: z.string() });
const reconciliationSchema = z.object({
  lastImportAt: z.string().nullable(),
  coveredUpTo: DAY.nullable(),
  gaps: z.array(z.object({ from: DAY, to: DAY })),
  unexplained: z.object({
    undone: tallySchema,
    held: tallySchema,
    missing: tallySchema,
    all: tallySchema,
  }),
});
export type Reconciliation = z.infer<typeof reconciliationSchema>;

const sourcesSchema = z.object({
  sources: z.array(
    z.object({ source: z.string(), enabled: z.boolean(), lastSeenAt: z.string().nullable() }),
  ),
});
export type SourceStatus = z.infer<typeof sourcesSchema>["sources"][number];

const filingSchema = z.object({
  /** Entries that arrived without a category, and how many of them were filed right. */
  arrived: z.number().int(),
  filed: z.number().int(),
  guessed: z.number().int(),
  corrected: z.number().int(),
});
export type Filing = z.infer<typeof filingSchema>;

const budgetSchema = z.object({
  category: z.object({
    id: z.number().int(),
    slug: z.string(),
    name: z.string(),
    emoji: z.string(),
  }),
  spent: z.string(),
  budget: z.string(),
  percent: z.number().int(),
  /** Spent past the budget; null until it is crossed. */
  over: z.string().nullable(),
});
export type Budget = z.infer<typeof budgetSchema>;

const reportSchema = z.object({
  id: z.number().int(),
  summary: summarySchema,
  /** Spending against the period before; null when there is nothing to compare with. */
  change: z.object({ paise: z.number().int(), amount: z.string() }).nullable(),
  budgets: z.array(budgetSchema),
  coveredUpTo: DAY.nullable(),
  filing: filingSchema,
  toReview: z.number().int(),
});

const notificationSchema = z.discriminatedUnion("kind", [
  budgetSchema.extend({
    id: z.number().int(),
    kind: z.literal("budget_alert"),
    level: z.enum(["warn", "over"]),
    day: DAY,
  }),
  z.object({
    id: z.number().int(),
    kind: z.literal("bill_due"),
    name: z.string(),
    amount: z.string().nullable(),
    dueDay: DAY,
    daysLeft: z.number().int(),
  }),
  reportSchema.extend({ kind: z.literal("weekly_report") }),
  reportSchema.extend({ kind: z.literal("monthly_report") }),
  z.object({
    id: z.number().int(),
    kind: z.literal("statement_stale"),
    coveredUpTo: DAY,
    daysAgo: z.number().int(),
  }),
]);
export type DueNotification = z.infer<typeof notificationSchema>;
export type Report = Extract<DueNotification, { kind: "weekly_report" | "monthly_report" }>;
const notificationsSchema = z.object({ notifications: z.array(notificationSchema) });

const budgetsSchema = z.object({
  month: z.object({ firstDay: DAY, lastDay: DAY }),
  budgets: z.array(budgetSchema),
});
export type Budgets = z.infer<typeof budgetsSchema>;
const removedSchema = z.object({ removed: z.boolean() });

/** The owner named the bill in this chat, so the name may be shown. */
const billSchema = z.object({
  id: z.string(),
  name: z.string(),
  day: z.number().int(),
  noticeDays: z.number().int(),
  amountPaise: z.number().int().nullable(),
  amount: z.string().nullable(),
  /** 1-12; null = every month. */
  months: z.array(z.number().int()).nullable(),
  nextDue: DAY,
});
export type Bill = z.infer<typeof billSchema>;
const billsSchema = z.object({ bills: z.array(billSchema) });
export interface BillInput {
  name: string;
  day: number;
  noticeDays: number;
  amountPaise: number | null;
  months: number[] | null;
}
/** A change the API checks: saved, or refused naming the field. */
export type Saved<T> = { kind: "saved"; value: T } | { kind: "invalid"; field: string };

const newsSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.number().int(),
    kind: z.literal("screenshot_saved"),
    transaction: transactionSchema,
    typedToo: z.boolean(),
  }),
  z.object({
    id: z.number().int(),
    kind: z.literal("screenshot_known"),
    transaction: transactionSchema,
  }),
  unreadSchema.extend({ id: z.number().int(), kind: z.literal("screenshot_unread") }),
]);
export type ScreenshotNews = z.infer<typeof newsSchema>;
const allNewsSchema = z.object({ notifications: z.array(newsSchema) });
const dismissedSchema = z.object({ changed: z.boolean() });
const okSchema = z.object({ ok: z.literal(true) });

export type SummaryPeriod = Summary["period"];

export type QuickLogResult =
  | { kind: "saved"; created: boolean; needsCategory: boolean; transaction: Transaction }
  | Unparseable;

export interface TransactionPatch {
  direction?: "debit" | "credit";
  paymentMethod?: string;
  categoryId?: number | null;
  note?: string | null;
  /** Parsed by the API, e.g. "1,250.50". */
  amountText?: string;
  /** Parsed by the API, e.g. "10/12" or "yesterday". */
  dateText?: string;
  /** Parsed by the API, e.g. "300 food 200 makeup"; null removes the split. */
  splitText?: string | null;
  /** Files one part of a split entry. */
  partCategory?: { position: number; categoryId: number };
}

export type UpdateResult =
  | { kind: "updated"; transaction: Transaction }
  | { kind: "invalid"; field: string }
  | Unparseable;

export interface ApiClient {
  getStatus(): Promise<ApiStatus>;
  quickLog(text: string, clientRef: string): Promise<QuickLogResult>;
  getTransaction(id: string): Promise<Transaction>;
  updateTransaction(id: string, patch: TransactionPatch): Promise<UpdateResult>;
  deleteTransaction(id: string): Promise<{ changed: boolean; transaction: Transaction }>;
  restoreTransaction(id: string): Promise<{ changed: boolean; transaction: Transaction }>;
  /** Categories that fit money out (debit) or money in (credit). */
  listCategories(direction: "debit" | "credit"): Promise<Category[]>;
  getSummary(period: SummaryPeriod): Promise<Summary>;
  /** The export address, masked ("r***@gmail.com"), or null if none is saved. */
  getExportEmail(): Promise<string | null>;
  setExportEmail(email: string): Promise<{ kind: "saved"; masked: string } | { kind: "invalid" }>;
  /** Emails the CSV. Throws ApiError with code no_export_email, email_not_configured or email_failed. */
  sendExport(): Promise<{ rows: number; to: string }>;
  /** Entries that count (not undone). */
  countTransactions(): Promise<number>;
  deleteAll(): Promise<{ batchId: string; count: number }>;
  restoreAll(batchId: string): Promise<{ count: number }>;
  /** The next question or uncategorised entry. `after` is the entry just skipped or filed. */
  nextReview(after?: string): Promise<NextReview>;
  /** changed = false if the question was already answered. */
  resolveReview(
    id: string,
    answer: ReviewAnswer,
  ): Promise<{ changed: boolean; transaction: Transaction }>;
  getReconciliation(): Promise<Reconciliation>;
  getSources(): Promise<SourceStatus[]>;
  /** How well entries of the last 30 days were filed without the owner. */
  getFiling(): Promise<Filing>;
  /** Reminders to send now (none during quiet hours). */
  getDueNotifications(): Promise<DueNotification[]>;
  /** What became of screenshots shared just now (at any hour). */
  getScreenshotNews(): Promise<ScreenshotNews[]>;
  /** changed = false if the unreadable screenshot was already dealt with. */
  dismissIssue(id: string): Promise<{ changed: boolean }>;
  markNotificationSent(id: number): Promise<void>;
  /** This month's budgets, with what is spent of each. */
  getBudgets(): Promise<Budgets>;
  setBudget(categoryId: number, amountPaise: number): Promise<Saved<null>>;
  /** false if the category had no budget. */
  removeBudget(categoryId: number): Promise<boolean>;
  listBills(): Promise<Bill[]>;
  addBill(bill: BillInput): Promise<Saved<Bill>>;
  updateBill(id: string, patch: Partial<BillInput>): Promise<Saved<Bill>>;
  removeBill(id: string): Promise<Bill>;
  restoreBill(id: string): Promise<Bill>;
}

/** Any failure talking to the API. `code` is the API's error code (e.g. "not_found", "deleted"). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The bot's only way to reach data: the API. It never talks to the database. */
export function createApiClient(opts: {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  /** Tests only: a fixed user instead of the update's sender. */
  telegramUser?: () => number;
}): ApiClient {
  const fetchFn = opts.fetchFn ?? fetch;
  const telegramUser = opts.telegramUser ?? currentTelegramUser;
  const base = opts.baseUrl.replace(/\/+$/, "");

  /** Sends a request; returns status and parsed JSON. Never includes the body in errors. */
  async function send(
    method: Method,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${opts.token}`,
      accept: "application/json",
      "x-cashlit-actor": "bot",
      // Whose data this is: the API answers for this user only (D-047). Throws if none.
      "x-cashlit-user": String(telegramUser()),
    };
    // Only send content-type with a body: Fastify rejects an empty JSON body.
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await fetchFn(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
      });
    } catch (err) {
      throw new ApiError(`API unreachable: ${(err as Error).name}`);
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      // fall through with null; the caller's schema check will fail
    }
    return { status: res.status, json };
  }

  /** Expects a 2xx matching `schema`; anything else becomes an ApiError with the API's code. */
  async function request<T>(
    method: Method,
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    const { status, json } = await send(method, path, body);
    if (status < 200 || status >= 300) {
      const err = errorBodySchema.safeParse(json);
      throw new ApiError(
        `API returned ${status}`,
        status,
        err.success ? err.data.error : undefined,
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ApiError("API returned an unexpected response", status);
    return parsed.data;
  }

  /** A write the API may refuse as invalid: that comes back as a value, not an error. */
  async function submit<T>(
    method: Method,
    path: string,
    schema: z.ZodType<T>,
    body: unknown,
  ): Promise<Saved<T>> {
    const { status, json } = await send(method, path, body);
    if (status >= 200 && status < 300) {
      const p = schema.safeParse(json);
      if (p.success) return { kind: "saved", value: p.data };
    }
    const err = errorBodySchema.safeParse(json);
    if (status === 400 && err.success && err.data.error === "invalid") {
      return { kind: "invalid", field: err.data.field ?? "body" };
    }
    throw new ApiError(`API returned ${status}`, status, err.success ? err.data.error : undefined);
  }

  const billPath = (id: string) => `/v1/bills/${encodeURIComponent(id)}`;
  const txPath = (id: string) => `/v1/transactions/${encodeURIComponent(id)}`;

  return {
    getStatus: () => request("GET", "/v1/status", statusSchema),

    async quickLog(text, clientRef) {
      const { status, json } = await send("POST", "/v1/quick-log", { text, clientRef });
      if (status === 422) {
        const p = unparseableSchema.safeParse(json);
        if (p.success) return { kind: "unparseable", reason: p.data.reason, sums: p.data.sums };
      }
      if (status === 200 || status === 201) {
        const p = savedSchema.safeParse(json);
        if (p.success) return { kind: "saved", ...p.data };
      }
      const err = errorBodySchema.safeParse(json);
      throw new ApiError(
        `API returned ${status}`,
        status,
        err.success ? err.data.error : undefined,
      );
    },

    getTransaction: async (id) => (await request("GET", txPath(id), oneSchema)).transaction,

    async updateTransaction(id, patch) {
      const { status, json } = await send("PATCH", txPath(id), patch);
      if (status === 200) {
        const p = oneSchema.safeParse(json);
        if (p.success) return { kind: "updated", transaction: p.data.transaction };
      }
      if (status === 422) {
        const p = unparseableSchema.safeParse(json);
        if (p.success) return { kind: "unparseable", reason: p.data.reason, sums: p.data.sums };
      }
      const err = errorBodySchema.safeParse(json);
      if (status === 400 && err.success && err.data.error === "invalid") {
        return { kind: "invalid", field: err.data.field ?? "body" };
      }
      throw new ApiError(
        `API returned ${status}`,
        status,
        err.success ? err.data.error : undefined,
      );
    },

    deleteTransaction: (id) => request("DELETE", txPath(id), changedSchema),
    restoreTransaction: (id) => request("POST", `${txPath(id)}/restore`, changedSchema),

    listCategories: async (direction) =>
      (await request("GET", `/v1/categories?direction=${direction}`, categoriesSchema)).categories,

    getSummary: (period) => request("GET", `/v1/summary?period=${period}`, summarySchema),

    getExportEmail: async () =>
      (await request("GET", "/v1/settings/export-email", exportEmailSchema)).email,

    async setExportEmail(email) {
      const { status, json } = await send("PUT", "/v1/settings/export-email", { email });
      if (status === 200) {
        const p = savedEmailSchema.safeParse(json);
        if (p.success) return { kind: "saved", masked: p.data.email };
      }
      const err = errorBodySchema.safeParse(json);
      if (status === 400 && err.success && err.data.error === "invalid") return { kind: "invalid" };
      throw new ApiError(
        `API returned ${status}`,
        status,
        err.success ? err.data.error : undefined,
      );
    },

    sendExport: () => request("POST", "/v1/export", exportSentSchema, {}),
    countTransactions: async () =>
      (await request("GET", "/v1/transactions/count", countSchema)).count,
    deleteAll: () => request("POST", "/v1/delete-all", deletedAllSchema, { confirm: "DELETE ALL" }),
    restoreAll: (batchId) => request("POST", "/v1/restore-all", countSchema, { batchId }),

    nextReview: (after) =>
      request(
        "GET",
        `/v1/review/next${after ? `?after=${encodeURIComponent(after)}` : ""}`,
        nextReviewSchema,
      ),
    resolveReview: (id, answer) =>
      request("POST", `/v1/review/${encodeURIComponent(id)}/resolve`, changedSchema, { answer }),
    getReconciliation: () => request("GET", "/v1/reconciliation", reconciliationSchema),
    getSources: async () => (await request("GET", "/v1/sources", sourcesSchema)).sources,
    getFiling: async () =>
      (await request("GET", "/v1/filing", z.object({ filing: filingSchema }))).filing,
    getDueNotifications: async () =>
      (await request("GET", "/v1/notifications/due", notificationsSchema)).notifications,
    getScreenshotNews: async () =>
      (await request("GET", "/v1/notifications/due?scope=instant", allNewsSchema)).notifications,
    dismissIssue: (id) =>
      request("POST", `/v1/review/issues/${encodeURIComponent(id)}/dismiss`, dismissedSchema),
    markNotificationSent: async (id) => {
      await request("POST", `/v1/notifications/${id}/sent`, okSchema);
    },
    getBudgets: () => request("GET", "/v1/budgets", budgetsSchema),
    async setBudget(categoryId, amountPaise) {
      const r = await submit("PUT", `/v1/budgets/${categoryId}`, z.unknown(), { amountPaise });
      return r.kind === "saved" ? { kind: "saved", value: null } : r;
    },
    removeBudget: async (categoryId) =>
      (await request("DELETE", `/v1/budgets/${categoryId}`, removedSchema)).removed,
    listBills: async () => (await request("GET", "/v1/bills", billsSchema)).bills,
    addBill: (bill) => submit("POST", "/v1/bills", billSchema, bill),
    updateBill: (id, patch) => submit("PATCH", billPath(id), billSchema, patch),
    removeBill: (id) => request("DELETE", billPath(id), billSchema),
    restoreBill: (id) => request("POST", `${billPath(id)}/restore`, billSchema),
  };
}
