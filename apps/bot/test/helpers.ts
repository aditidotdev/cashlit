import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import { vi } from "vitest";
import type { ApiClient, Bill, Category, Transaction } from "../src/api-client";
import { createBot } from "../src/bot";

export const OWNER = 111111111;
/** A second allowed user (D-047). */
export const BROTHER = 333333333;
export const STRANGER = 222222222;
export const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake12";
export const NOW = new Date("2026-12-13T08:30:00Z"); // Sun 13 Dec 2026, 14:00 IST
export const TX = "0b6c5a3e-6f1d-4c1e-9a43-1f2d3c4b5a69";
export const NONE = { count: 0, total: "₹0" };
export const BATCH = "5d0e7c1a-2b3c-4d5e-8f90-a1b2c3d4e5f6";

export const botInfo = {
  id: 999,
  is_bot: true,
  first_name: "Cashlit",
  username: "cashlit_test_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as Bot["botInfo"];

export const CATEGORIES: Category[] = [
  { id: 1, slug: "food", name: "Food", emoji: "🍽️", kind: "expense", parentId: null },
  {
    id: 8,
    slug: "personal_care",
    name: "Personal care",
    emoji: "💇",
    kind: "expense",
    parentId: null,
  },
  { id: 16, slug: "chai_snacks", name: "Chai & snacks", emoji: "🍵", kind: "expense", parentId: 1 },
  { id: 17, slug: "groceries", name: "Groceries", emoji: "🛒", kind: "expense", parentId: 1 },
];

export function tx(over: Partial<Transaction> = {}): Transaction {
  return {
    id: TX,
    amountPaise: 25_000,
    amount: "₹250",
    direction: "debit",
    occurredAt: NOW.toISOString(),
    paymentMethod: "upi",
    account: { slug: "sbi_savings", label: "SBI savings" },
    category: CATEGORIES[2] as Category,
    parts: [],
    payeeName: null,
    note: "chai",
    source: "manual",
    status: "confirmed",
    deleted: false,
    ...over,
  };
}

export const NO_FILING = { arrived: 0, filed: 0, guessed: 0, corrected: 0 };
export const NO_BUDGETS = { month: { firstDay: "2026-12-01", lastDay: "2026-12-31" }, budgets: [] };
export const BILL_ID = "b1b1b1b1-0000-4000-8000-000000000001";

/** A bill as the API returns it. */
export function bill(over: Partial<Bill> = {}): Bill {
  const amountPaise = over.amountPaise ?? null;
  return {
    id: BILL_ID,
    name: "Rent",
    day: 5,
    noticeDays: 2,
    months: null,
    nextDue: "2027-01-05",
    ...over,
    amountPaise,
    amount: amountPaise === null ? null : `₹${amountPaise / 100}`,
  };
}

/** An ApiClient whose methods are vi.fn() with happy-path defaults; overrides are spied too. */
export function fakeApi(over: Partial<ApiClient> = {}) {
  const spied = Object.fromEntries(
    Object.entries(over).map(([k, fn]) => [k, vi.isMockFunction(fn) ? fn : vi.fn(fn)]),
  ) as Partial<ApiClient>;
  return {
    getStatus: vi.fn<ApiClient["getStatus"]>(async () => ({
      status: "ok",
      db: "ok",
      schemaVersion: "2",
      dbTimeUtc: "2026-12-12T12:35:00.000Z",
    })),
    quickLog: vi.fn<ApiClient["quickLog"]>(async () => ({
      kind: "saved",
      created: true,
      needsCategory: false,
      transaction: tx(),
    })),
    getTransaction: vi.fn<ApiClient["getTransaction"]>(async () => tx()),
    updateTransaction: vi.fn<ApiClient["updateTransaction"]>(async () => ({
      kind: "updated",
      transaction: tx(),
    })),
    deleteTransaction: vi.fn<ApiClient["deleteTransaction"]>(async () => ({
      changed: true,
      transaction: tx({ deleted: true }),
    })),
    restoreTransaction: vi.fn<ApiClient["restoreTransaction"]>(async () => ({
      changed: true,
      transaction: tx(),
    })),
    listCategories: vi.fn<ApiClient["listCategories"]>(async () => CATEGORIES),
    getSummary: vi.fn<ApiClient["getSummary"]>(async (period) => ({
      period,
      firstDay: "2026-12-13",
      lastDay: "2026-12-13",
      debit: { totalPaise: 0, total: "₹0", count: 0, byCategory: [] },
      credit: { totalPaise: 0, total: "₹0", count: 0, byCategory: [] },
      moved: { totalPaise: 0, total: "₹0", count: 0 },
      count: 0,
    })),
    getExportEmail: vi.fn<ApiClient["getExportEmail"]>(async () => "r***@gmail.com"),
    setExportEmail: vi.fn<ApiClient["setExportEmail"]>(async () => ({
      kind: "saved",
      masked: "p***@example.com",
    })),
    sendExport: vi.fn<ApiClient["sendExport"]>(async () => ({ rows: 3, to: "r***@gmail.com" })),
    countTransactions: vi.fn<ApiClient["countTransactions"]>(async () => 3),
    deleteAll: vi.fn<ApiClient["deleteAll"]>(async () => ({ batchId: BATCH, count: 3 })),
    restoreAll: vi.fn<ApiClient["restoreAll"]>(async () => ({ count: 3 })),
    nextReview: vi.fn<ApiClient["nextReview"]>(async () => ({ remaining: 0, card: null })),
    resolveReview: vi.fn<ApiClient["resolveReview"]>(async () => ({
      changed: true,
      transaction: tx(),
    })),
    getReconciliation: vi.fn<ApiClient["getReconciliation"]>(async () => ({
      lastImportAt: null,
      coveredUpTo: null,
      gaps: [],
      unexplained: { undone: NONE, held: NONE, missing: NONE, all: NONE },
    })),
    getSources: vi.fn<ApiClient["getSources"]>(async () => []),
    getFiling: vi.fn<ApiClient["getFiling"]>(async () => NO_FILING),
    getDueNotifications: vi.fn<ApiClient["getDueNotifications"]>(async () => []),
    getScreenshotNews: vi.fn<ApiClient["getScreenshotNews"]>(async () => []),
    dismissIssue: vi.fn<ApiClient["dismissIssue"]>(async () => ({ changed: true })),
    markNotificationSent: vi.fn<ApiClient["markNotificationSent"]>(async () => {}),
    getBudgets: vi.fn<ApiClient["getBudgets"]>(async () => NO_BUDGETS),
    setBudget: vi.fn<ApiClient["setBudget"]>(async () => ({ kind: "saved", value: null })),
    removeBudget: vi.fn<ApiClient["removeBudget"]>(async () => true),
    listBills: vi.fn<ApiClient["listBills"]>(async () => []),
    addBill: vi.fn<ApiClient["addBill"]>(async (b) => ({ kind: "saved", value: bill(b) })),
    updateBill: vi.fn<ApiClient["updateBill"]>(async (id, p) => ({
      kind: "saved",
      value: bill({ ...p, id }),
    })),
    removeBill: vi.fn<ApiClient["removeBill"]>(async (id) => bill({ id })),
    restoreBill: vi.fn<ApiClient["restoreBill"]>(async (id) => bill({ id })),
    ...(spied as Record<string, never>),
  };
}

export interface Sent {
  method: string;
  payload: Record<string, unknown>;
}

/** A real bot with a fake API client; every outgoing Telegram call is captured, none sent. */
export function setup(api: ApiClient = fakeApi(), clock: { now: Date } = { now: NOW }) {
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger("test", {
    destination: new Writable({
      write(chunk, _e, cb) {
        for (const l of chunk.toString().split("\n").filter(Boolean)) logs.push(JSON.parse(l));
        cb();
      },
    }),
  });
  const bot = createBot({
    token: TOKEN,
    allowedIds: [OWNER, BROTHER],
    api,
    logger,
    hashKey: "k".repeat(32),
    botInfo,
    now: () => clock.now,
  });
  const sent: Sent[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: true } as never;
  });
  return { bot, sent, logs, api };
}

let nextId = 1000;

export function message(fromId: number | undefined, text: string, chatType = "private"): Update {
  const chatId = chatType === "private" ? (fromId ?? 1) : -100123;
  const id = nextId++;
  return {
    update_id: id,
    message: {
      message_id: id,
      date: 1_765_000_000,
      chat:
        chatType === "private"
          ? { id: chatId, type: "private", first_name: "X" }
          : ({ id: chatId, type: chatType, title: "Group" } as never),
      ...(fromId === undefined
        ? {}
        : { from: { id: fromId, is_bot: false, first_name: "Someone" } }),
      text,
      ...(text.startsWith("/")
        ? {
            entities: [
              { type: "bot_command", offset: 0, length: (text.split(" ")[0] ?? text).length },
            ],
          }
        : {}),
    },
  } as Update;
}

/** A sticker (non-text) message from the owner. */
export function sticker(): Update {
  const id = nextId++;
  return {
    update_id: id,
    message: {
      message_id: id,
      date: 1_765_000_000,
      chat: { id: OWNER, type: "private", first_name: "X" },
      from: { id: OWNER, is_bot: false, first_name: "Someone" },
      sticker: {
        file_id: "f",
        file_unique_id: "u",
        type: "regular",
        width: 1,
        height: 1,
        is_animated: false,
        is_video: false,
      },
    },
  } as Update;
}

/** A button press on bot message `messageId`. */
export function press(
  data: string,
  fromId = OWNER,
  messageId = 500,
  /** When the message with the button was sent (seconds). */
  date = 1_765_000_000,
): Update {
  const id = nextId++;
  return {
    update_id: id,
    callback_query: {
      id: String(id),
      chat_instance: "ci",
      from: { id: fromId, is_bot: false, first_name: "Someone" },
      data,
      message: {
        message_id: messageId,
        date,
        chat: { id: fromId, type: "private", first_name: "X" },
        from: { id: 999, is_bot: true, first_name: "Cashlit" },
        text: "old text",
      },
    },
  } as Update;
}

/** Button labels of an inline keyboard in a captured payload, row by row. */
export function buttons(payload: Record<string, unknown>): string[][] {
  const markup = payload.reply_markup as { inline_keyboard?: { text: string }[][] } | undefined;
  return (markup?.inline_keyboard ?? []).map((row) => row.map((b) => b.text));
}

/** Callback data of every button, flattened. */
export function buttonData(payload: Record<string, unknown>): string[] {
  const markup = payload.reply_markup as
    | { inline_keyboard?: { callback_data: string }[][] }
    | undefined;
  return (markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
}
