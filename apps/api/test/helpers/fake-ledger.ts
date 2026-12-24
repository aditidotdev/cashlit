import { vi } from "vitest";
import { loadAppConfig } from "../../src/config";
import type { ScreenshotIngest } from "../../src/ingest/screenshot";
import { createQuickLogParser } from "../../src/ledger/quicklog";
import {
  type CategoryRef,
  LedgerError,
  type LedgerRepo,
  type Summary,
  type TransactionView,
} from "../../src/ledger/repo";
import type { Mailer } from "../../src/mailer";
import type { Notifier } from "../../src/notifications";
import type { PlansRepo } from "../../src/plans";
import type { ImportReport, Reconciler } from "../../src/reconcile";
import type { ReconcileQueries } from "../../src/reconcile/queries";
import type { LedgerRouteDeps } from "../../src/routes/ledger";
import type { SettingsRepo } from "../../src/settings";

export const config = loadAppConfig();
export const NOW = new Date("2026-12-13T08:30:00Z"); // Sunday 13 Dec 2026, 14:00 IST
export const TX_ID = "0b6c5a3e-6f1d-4c1e-9a43-1f2d3c4b5a69";

export const CATEGORIES: CategoryRef[] = [
  {
    id: 1,
    slug: "eating_out",
    name: "Eating out / Ordered",
    emoji: "🍕",
    kind: "expense",
    parentId: null,
  },
  { id: 4, slug: "bills", name: "Bills", emoji: "🧾", kind: "expense", parentId: null },
  { id: 13, slug: "income", name: "Income", emoji: "💰", kind: "income", parentId: null },
  { id: 16, slug: "electricity", name: "Electricity", emoji: "💡", kind: "expense", parentId: 4 },
  { id: 40, slug: "salary", name: "Salary", emoji: "💼", kind: "income", parentId: 13 },
  { id: 43, slug: "transfers", name: "Transfers", emoji: "🔄", kind: "transfer", parentId: null },
];

export function sampleView(over: Partial<TransactionView> = {}): TransactionView {
  return {
    id: TX_ID,
    amountPaise: 25_000,
    direction: "debit",
    occurredAt: NOW,
    paymentMethod: "upi",
    account: { id: 1, slug: "sbi_savings", label: "SBI savings" },
    category: CATEGORIES[0] as CategoryRef,
    parts: [],
    payeeName: null,
    payeeFromBank: false,
    note: "chai",
    source: "manual",
    refNo: null,
    status: "confirmed",
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
    ...over,
  };
}

const emptySide = { totalPaise: 0, count: 0, byCategory: [] };

/** A LedgerRepo whose methods are vi.fn() with happy-path defaults. */
export function fakeRepo() {
  return {
    create: vi.fn<LedgerRepo["create"]>(async () => ({ created: true, transaction: sampleView() })),
    get: vi.fn<LedgerRepo["get"]>(async (): Promise<TransactionView | null> => sampleView()),
    list: vi.fn<LedgerRepo["list"]>(async () => ({ items: [sampleView()], nextCursor: null })),
    update: vi.fn<LedgerRepo["update"]>(async () => sampleView()),
    softDelete: vi.fn<LedgerRepo["softDelete"]>(async () => ({
      changed: true,
      transaction: sampleView({ deletedAt: NOW }),
    })),
    restore: vi.fn<LedgerRepo["restore"]>(async () => ({
      changed: true,
      transaction: sampleView(),
    })),
    softDeleteAll: vi.fn<LedgerRepo["softDeleteAll"]>(async () => ({ batchId: TX_ID, count: 0 })),
    restoreAll: vi.fn<LedgerRepo["restoreAll"]>(async () => ({ count: 0 })),
    summary: vi.fn<LedgerRepo["summary"]>(
      async (bounds): Promise<Summary> => ({
        bounds,
        debit: emptySide,
        credit: emptySide,
        moved: { totalPaise: 0, count: 0 },
        count: 0,
      }),
    ),
    listCategories: vi.fn<LedgerRepo["listCategories"]>(async () => CATEGORIES),
    exportRows: vi.fn<LedgerRepo["exportRows"]>(async () => [sampleView()]),
    fileGuess: vi.fn<LedgerRepo["fileGuess"]>(async () => true),
    settleGuess: vi.fn<LedgerRepo["settleGuess"]>(async () => true),
    linkPayees: vi.fn<LedgerRepo["linkPayees"]>(async () => undefined),
    countActive: vi.fn<LedgerRepo["countActive"]>(async () => 1),
  } satisfies LedgerRepo;
}

export function fakeLedgerDeps(repo: LedgerRepo = fakeRepo()): LedgerRouteDeps {
  return { repo, config, parseQuickLog: createQuickLogParser(config), now: () => NOW };
}

/** Settings store in memory, mailer that records what it would send. */
export function fakeExportDeps(email: string | null = "rohit.k@gmail.com") {
  let stored = email;
  const settings = {
    getExportEmail: vi.fn<SettingsRepo["getExportEmail"]>(async () => stored),
    setExportEmail: vi.fn<SettingsRepo["setExportEmail"]>(async (value) => {
      stored = value;
    }),
  } satisfies SettingsRepo;
  const mailer = { sendExport: vi.fn<Mailer["sendExport"]>(async () => {}) } satisfies Mailer;
  return { settings, mailer };
}

export const emptyReport: ImportReport = {
  periodStart: "2026-12-01",
  periodEnd: "2026-12-10",
  lastDayPartial: false,
  startDay: "2026-12-05",
  counts: { known: 0, matched: 0, added: 0, held: 0, history: 0, missing: 0 },
  gaps: [],
  lines: [],
};

/** Reconciler and its queries with nothing to report. */
export function fakeReconcileDeps() {
  const none = { count: 0, totalPaise: 0 };
  const reconciler = {
    settle: vi.fn<Reconciler["settle"]>(async () => 0),
    importStatement: vi.fn<Reconciler["importStatement"]>(async () => emptyReport),
    resolve: vi.fn<Reconciler["resolve"]>(async () => ({
      changed: true,
      transaction: sampleView(),
    })),
  } satisfies Reconciler;
  const queries = {
    status: vi.fn<ReconcileQueries["status"]>(async () => ({
      lastImportAt: null,
      coveredUpTo: null,
      gaps: [],
      unexplained: { undone: none, held: none, missing: none },
    })),
    nextReview: vi.fn<ReconcileQueries["nextReview"]>(async () => ({ remaining: 0, card: null })),
    sources: vi.fn<ReconcileQueries["sources"]>(async () => []),
    filing: vi.fn<ReconcileQueries["filing"]>(async () => ({
      arrived: 20,
      filed: 14,
      guessed: 16,
      corrected: 2,
    })),
  } satisfies ReconcileQueries;
  return { reconciler, queries };
}

/** A notifier with nothing due. */
export function fakeNotificationDeps() {
  const notifier = {
    due: vi.fn<Notifier["due"]>(async () => []),
    instant: vi.fn<Notifier["instant"]>(async () => []),
    markSent: vi.fn<Notifier["markSent"]>(async () => {}),
  } satisfies Notifier;
  return { notifier };
}

export const INGEST_TOKEN = "i".repeat(64);
/** The one user the fakes know, as the bot names them. */
export const TELEGRAM_ID = 111;
export const USER_ID = "00000000-0000-4000-8000-00000000000a";
/** Headers of a request from the bot for that user. */
export const USER_HEADER = { "x-cashlit-user": String(TELEGRAM_ID) };

/** Knows one user: Telegram ID 111, whose phone token is INGEST_TOKEN. */
export function fakeUsers(userId = USER_ID) {
  return {
    idForTelegram: vi.fn(async (id: number) => (id === TELEGRAM_ID ? userId : null)),
    idForIngestToken: vi.fn(async (token: string) => (token === INGEST_TOKEN ? userId : null)),
  };
}

/** The phone's route is on, and every screenshot is saved. */
export function fakeIngestDeps() {
  const screenshots = {
    ingest: vi.fn<ScreenshotIngest["ingest"]>(async () => ({ result: "saved" })),
    dismiss: vi.fn<ScreenshotIngest["dismiss"]>(async () => ({ changed: true })),
  } satisfies ScreenshotIngest;
  return { enabled: true, screenshots };
}

/** No budgets or bills; changes are refused as not found. */
export function fakePlansDeps() {
  const missing = async (): Promise<never> => {
    throw new LedgerError("not_found");
  };
  const plans = {
    listBudgets: vi.fn<PlansRepo["listBudgets"]>(async () => []),
    setBudget: vi.fn<PlansRepo["setBudget"]>(missing),
    removeBudget: vi.fn<PlansRepo["removeBudget"]>(async () => false),
    listBills: vi.fn<PlansRepo["listBills"]>(async () => []),
    addBill: vi.fn<PlansRepo["addBill"]>(missing),
    updateBill: vi.fn<PlansRepo["updateBill"]>(missing),
    removeBill: vi.fn<PlansRepo["removeBill"]>(missing),
    restoreBill: vi.fn<PlansRepo["restoreBill"]>(missing),
    importFromFiles: vi.fn<PlansRepo["importFromFiles"]>(async () => ({ budgets: 0, bills: 0 })),
  } satisfies PlansRepo;
  return { plans };
}
