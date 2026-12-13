import { vi } from "vitest";
import { loadAppConfig } from "../../src/config";
import { createQuickLogParser } from "../../src/ledger/quicklog";
import type { CategoryRef, LedgerRepo, Summary, TransactionView } from "../../src/ledger/repo";
import type { Mailer } from "../../src/mailer";
import type { LedgerRouteDeps } from "../../src/routes/ledger";
import type { SettingsRepo } from "../../src/settings";

export const config = loadAppConfig();
export const NOW = new Date("2026-12-13T08:30:00Z"); // Sunday 13 Dec 2026, 14:00 IST
export const TX_ID = "0b6c5a3e-6f1d-4c1e-9a43-1f2d3c4b5a69";

export const CATEGORIES: CategoryRef[] = [
  { id: 1, slug: "food", name: "Food", emoji: "🍽️", kind: "expense", parentId: null },
  { id: 13, slug: "income", name: "Income", emoji: "💰", kind: "income", parentId: null },
  { id: 16, slug: "chai_snacks", name: "Chai & snacks", emoji: "🍵", kind: "expense", parentId: 1 },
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
    category: CATEGORIES[2] as CategoryRef,
    payeeName: null,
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
