import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import {
  auditLog,
  categories,
  payees,
  reviewItems,
  statementImports,
  statementLines,
  transactions,
} from "../src/db/schema";
import { periodBounds } from "../src/ledger/periods";
import {
  createLedgerRepo,
  type LedgerRepo,
  type NewTransaction,
  type TransactionView,
} from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import {
  type Answer,
  createReconciler,
  type ImportReport,
  type Reconciler,
  type StatementInput,
} from "../src/reconcile";
import { createReconcileQueries, type ReconcileQueries } from "../src/reconcile/queries";
import { bankAccount } from "./helpers/bank-file";
import { ME, openTestDb, resetLedger, testDbUrl, USER_A, USER_B } from "./helpers/test-db";

const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
const config = loadAppConfig();
const now = new Date("2026-11-30T06:00:00Z");
/** Afternoon in India on a November day. */
const on = (day: number) => new Date(Date.UTC(2026, 10, day, 9, 30));

describe.skipIf(!testDbUrl)("statement import (Postgres)", () => {
  let conn: { db: Db; close: () => Promise<void> };
  let db: Db;
  let repo: LedgerRepo;
  let reconciler: Reconciler;
  let queries: ReconcileQueries;
  const catId: Record<string, number> = {};

  beforeAll(async () => {
    conn = await openTestDb();
    db = conn.db;
    repo = createLedgerRepo(db, cipher, config, ME);
    reconciler = createReconciler(db, cipher, config, ME);
    queries = createReconcileQueries(db, cipher, config, ME);
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(db);
    await syncReferenceData(db, config);
    for (const c of await db.select().from(categories)) catId[c.slug] = c.id;
  });

  const load = (s: StatementInput, dryRun = false) =>
    reconciler.importStatement(s, "script", { dryRun, now });
  const log = async (day: number, rupees: number, over: Partial<NewTransaction> = {}) =>
    (
      await repo.create(
        {
          amountPaise: rupees * 100,
          direction: "debit",
          occurredAt: on(day),
          paymentMethod: "upi",
          ...over,
        },
        "bot",
      )
    ).transaction;
  const openItems = () =>
    db.select().from(reviewItems).where(isNull(reviewItems.resolvedAt)).orderBy(reviewItems.kind);
  const answer = async (a: Answer) => {
    const [item] = await openItems();
    await reconciler.resolve(item?.id as string, a, "bot");
  };
  const active = async () => (await repo.exportRows()) as TransactionView[];
  const outcomes = (r: ImportReport) => r.lines.map((l) => l.outcome);
  const spent = async () =>
    (await repo.summary(periodBounds("month", now, "Asia/Kolkata"))).debit.totalPaise;
  const rejection = (p: Promise<unknown>) =>
    p.then(
      () => "accepted",
      (e: { code?: string; day?: string }) => [e.code, e.day],
    );

  it("links a logged entry, adds the rest, and counts everything once", async () => {
    const tea = await log(5, 20, { categoryId: catId.eating_out, note: "masala chai" });
    const bank = bankAccount([
      ["2026-11-05", -20, { payee: "TEA STAL", refNo: "612345678901" }],
      ["2026-11-06", -300, { payee: "ROHIT K", note: "movie" }],
    ]);
    const report = await load(bank.file("2026-11-01", "2026-11-10"));

    expect(outcomes(report)).toEqual(["matched", "added"]);
    expect(await spent()).toBe(32_000);
    const [first, second] = await active();
    // The owner's words stay; the bank fills the gaps.
    expect(first).toMatchObject({
      id: tea.id,
      source: "manual",
      occurredAt: on(5),
      note: "masala chai",
      payeeName: "TEA STAL",
      refNo: "612345678901",
      category: { slug: "eating_out" },
    });
    expect(second).toMatchObject({
      source: "statement",
      category: { slug: "entertainment" }, // from the note
      status: "confirmed",
      payeeName: "ROHIT K",
      note: "movie",
      occurredAt: new Date("2026-11-06T06:30:00Z"),
    });
  });

  it("importing the same or an overlapping file adds only new lines", async () => {
    await log(1, 999_999);
    const bank = bankAccount([
      ["2026-11-02", -20],
      ["2026-11-02", -20], // two equal payments on one day
      ["2026-11-07", -50],
      ["2026-11-07", -70], // made after the first file was downloaded
      ["2026-11-09", -90],
    ]);
    const early = bank.file("2026-11-01", "2026-11-07", { lastDayPartial: true });
    early.lines = early.lines.slice(0, 3);
    early.closingPaise = early.lines[2]?.balancePaise as number;

    expect((await load(early)).counts).toMatchObject({ added: 3, known: 0 });
    expect((await load(early)).counts).toMatchObject({ added: 0, known: 3 });
    const later = await load(bank.file("2026-11-07", "2026-11-10"));
    expect(outcomes(later)).toEqual(["known", "added", "added"]);
    expect(later.gaps).toEqual([]);
    expect((await active()).filter((t) => t.source === "statement")).toHaveLength(5);
  });

  it("one monthly file gives the same ledger as weekly files", async () => {
    const bank = bankAccount(
      Array.from({ length: 28 }, (_, i) => [
        `2026-11-${String(i + 1).padStart(2, "0")}`,
        i % 5 === 0 ? 1000 : -(i + 10),
      ]),
    );
    const ledger = async () => {
      for (const d of [3, 12, 19]) await log(d, d + 9);
      return async () =>
        (await active()).map((t) => [t.occurredAt, t.direction, t.amountPaise, t.source]);
    };
    const monthly = await ledger();
    await load(bank.file("2026-11-01", "2026-11-28"));
    const expected = await monthly();

    await resetLedger(db);
    await syncReferenceData(db, config);
    const weekly = await ledger();
    for (const [a, b] of [
      ["01", "07"],
      ["08", "14"],
      ["15", "21"],
      ["22", "28"],
    ]) {
      await load(bank.file(`2026-11-${a}`, `2026-11-${b}`));
    }
    expect(await weekly()).toEqual(expected);
    expect(expected).toHaveLength(28);
  });

  it("a dry run reports exactly what the import does, and saves nothing", async () => {
    await log(5, 20);
    await log(8, 50);
    const s = bankAccount([
      ["2026-11-05", -20],
      ["2026-11-06", -50],
      ["2026-11-07", -70],
    ]).file("2026-11-01", "2026-11-20");
    const preview = await load(s, true);
    expect(await db.select().from(statementImports)).toHaveLength(0);
    expect(await db.select().from(statementLines)).toHaveLength(0);
    expect(await active()).toHaveLength(2);
    expect(await load(s)).toEqual(preview);
    expect(outcomes(preview)).toEqual(["matched", "held", "added"]);
  });

  describe("history", () => {
    it("lines before the first logged entry are added quietly", async () => {
      await log(10, 20);
      const r = await load(
        bankAccount([
          ["2026-11-02", -100],
          ["2026-11-10", -20],
          ["2026-11-11", -30],
        ]).file("2026-11-01", "2026-11-20"),
      );
      expect(r.startDay).toBe("2026-11-10");
      expect(r.counts).toMatchObject({ added: 2, matched: 1, history: 1, missing: 0 });
      expect(r.lines.map((l) => l.history)).toEqual([true, false, false]);
    });

    it("everything is history when nothing was logged; undone entries don't count", async () => {
      const t = await log(3, 20);
      await repo.softDelete(t.id, "bot");
      const r = await load(bankAccount([["2026-11-05", -20]]).file("2026-11-01", "2026-11-20"));
      expect(r).toMatchObject({ startDay: null, counts: { history: 1, missing: 0 } });
    });
  });

  describe("held lines", () => {
    const file = () =>
      bankAccount([["2026-11-06", -50, { payee: "ROHIT K", note: "cab" }]]).file(
        "2026-11-01",
        "2026-11-20",
      );

    it("are asked about and not counted twice meanwhile", async () => {
      await log(8, 50);
      const r = await load(file());
      expect(r.counts).toMatchObject({ held: 1, added: 0, missing: 0 });
      expect(await spent()).toBe(5_000);
      const [line] = await db.select().from(statementLines);
      expect(line?.heldDetailsEnc).toMatch(/^v1\./);
      expect(await openItems()).toMatchObject([{ kind: "confirm_match" }]);
    });

    it("'same' links them", async () => {
      const t = await log(8, 50);
      await load(file());
      await answer("same");
      expect(await openItems()).toEqual([]);
      expect(await spent()).toBe(5_000);
      expect(await repo.get(t.id)).toMatchObject({ payeeName: "ROHIT K", note: null });
      expect(await db.select().from(statementLines)).toMatchObject([
        { state: "matched", transactionId: t.id, heldDetailsEnc: null },
      ]);
    });

    it("'separate' adds the bank line, then asks about the entry the bank doesn't show", async () => {
      const t = await log(8, 50);
      await load(file());
      await answer("separate");
      expect(await spent()).toBe(10_000);
      expect((await active())[0]).toMatchObject({ source: "statement", note: "cab" });
      expect(await openItems()).toMatchObject([{ kind: "not_in_statement", transactionId: t.id }]);
    });

    it("undoing the entry settles the question: the bank line is added", async () => {
      const t = await log(8, 50);
      await log(1, 7, { paymentMethod: "cash" });
      await load(file());
      const [item] = await openItems();
      await repo.softDelete(t.id, "bot");
      await reconciler.resolve(item?.id as string, "same", "bot"); // a late tap is harmless
      expect(await openItems()).toEqual([]);
      expect((await active()).map((x) => x.source)).toEqual(["manual", "statement"]);
      expect(await db.select().from(reviewItems)).toMatchObject([{ resolution: "obsolete" }]);
    });

    it("/delete_all hides entries without turning held lines into new ones", async () => {
      await log(8, 50);
      await load(file());
      const { batchId } = await repo.softDeleteAll("bot");
      await load(file());
      expect(await active()).toEqual([]);
      await repo.restoreAll(batchId, "bot");
      expect(await openItems()).toHaveLength(1);
    });
  });

  describe("entries the bank doesn't show", () => {
    const bank = bankAccount([
      ["2026-11-05", -20],
      ["2026-11-18", -40],
    ]);
    const setup = async () => {
      await log(5, 20);
      const odd = await log(7, 333);
      return odd;
    };

    it("are asked about only once enough later days are covered", async () => {
      const odd = await setup();
      expect((await load(bank.file("2026-11-01", "2026-11-09"))).counts.missing).toBe(0);
      expect((await load(bank.file("2026-11-01", "2026-11-10"))).counts.missing).toBe(1);
      expect((await load(bank.file("2026-11-01", "2026-11-20"))).counts.missing).toBe(0); // once
      expect(await openItems()).toMatchObject([{ transactionId: odd.id }]);
    });

    it("cash entries are never asked about", async () => {
      await log(5, 20, { paymentMethod: "cash" });
      expect((await load(bank.file("2026-11-01", "2026-11-20"))).counts.missing).toBe(0);
    });

    it("'cash' moves it to the cash wallet", async () => {
      const odd = await setup();
      await load(bank.file("2026-11-01", "2026-11-20"));
      await answer("cash");
      expect((await repo.get(odd.id))?.account.slug).toBe("cash");
      expect(await openItems()).toEqual([]);
    });

    it("'duplicate' undoes it", async () => {
      const odd = await setup();
      await load(bank.file("2026-11-01", "2026-11-20"));
      await answer("duplicate");
      expect((await repo.get(odd.id))?.deletedAt).not.toBeNull();
    });

    it("'keep' leaves it and never asks again", async () => {
      const odd = await setup();
      await load(bank.file("2026-11-01", "2026-11-20"));
      await answer("keep");
      expect((await load(bank.file("2026-11-01", "2026-11-20"))).counts.missing).toBe(0);
      expect((await repo.get(odd.id))?.deletedAt).toBeNull();
    });

    it("rejects an answer to the other kind of question, and an unknown one", async () => {
      await setup();
      await load(bank.file("2026-11-01", "2026-11-20"));
      const [item] = await openItems();
      await expect(reconciler.resolve(item?.id as string, "same", "bot")).rejects.toMatchObject({
        code: "invalid",
      });
      await expect(
        reconciler.resolve("00000000-0000-4000-8000-000000000000", "keep", "bot"),
      ).rejects.toMatchObject({ code: "not_found" });
    });
  });

  it("marks withdrawals as transfers and card charges as bank charges", async () => {
    await log(1, 1, { paymentMethod: "cash" });
    const plain = { method: "other", refNo: null, payee: null, upiId: null };
    await load(
      bankAccount([
        ["2026-11-05", -2000, { ...plain, kind: "cash_withdrawal", note: "ATM WDL" }],
        ["2026-11-06", -236, { ...plain, kind: "bank_charge", note: "ATM AMC" }],
      ]).file("2026-11-01", "2026-11-10"),
    );
    const [, atm, fee] = await active();
    expect(atm?.category?.slug).toBe("cash_withdrawal");
    expect(fee).toMatchObject({ category: { slug: "bank_charges" }, status: "confirmed" });
    expect(await spent()).toBe(100 + 23_600);
  });

  it("same bank name with different UPI IDs is different people, never a typed payee", async () => {
    await log(1, 5, { payeeName: "Rohit K", paymentMethod: "cash" });
    await load(
      bankAccount([
        ["2026-11-05", -10, { payee: "ROHIT K", upiId: "rohit.k1" }],
        ["2026-11-06", -11, { payee: "ROHIT K", upiId: "rohitkum" }],
        ["2026-11-07", -12, { payee: "ROHIT K", upiId: "rohit.k1" }],
      ]).file("2026-11-01", "2026-11-10"),
    );
    const rows = await db.select().from(payees);
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toMatch(/rohit/i);
  });

  it("locks amount, direction and account of a linked entry, nothing else", async () => {
    const t = await log(5, 20);
    await load(bankAccount([["2026-11-05", -20]]).file("2026-11-01", "2026-11-10"));
    for (const patch of [
      { amountPaise: 2_100 },
      { direction: "credit" as const },
      { paymentMethod: "cash" },
    ]) {
      await expect(repo.update(t.id, patch, "bot")).rejects.toMatchObject({ code: "reconciled" });
    }
    const ok = await repo.update(
      t.id,
      { note: "tea", categoryId: catId.eating_out ?? null, paymentMethod: "card" },
      "bot",
    );
    expect(ok).toMatchObject({ note: "tea", paymentMethod: "card" });
    expect((await repo.softDelete(t.id, "bot")).changed).toBe(true);
    // Undone on purpose: importing again doesn't bring it back.
    await load(bankAccount([["2026-11-05", -20]]).file("2026-11-01", "2026-11-10"));
    expect(await active()).toEqual([]);
  });

  describe("refused files change nothing", () => {
    const bank = bankAccount([
      ["2026-11-02", -20],
      ["2026-11-05", -30],
    ]);
    const unchanged = async () => {
      expect(await db.select().from(statementImports)).toHaveLength(1);
      expect(await db.select().from(statementLines)).toHaveLength(2);
    };
    beforeEach(async () => {
      await load(bank.file("2026-11-01", "2026-11-10"));
    });

    it("another account", async () => {
      const other = bank.file("2026-11-01", "2026-11-12", { accountLast4: "9999" });
      expect(await rejection(load(other))).toEqual(["wrong_account", undefined]);
      await unchanged();
    });

    it("different lines for days already imported", async () => {
      const shifted = bankAccount([
        ["2026-11-02", -20],
        ["2026-11-05", -31],
      ]).file("2026-11-01", "2026-11-12");
      expect(await rejection(load(shifted))).toEqual(["overlap_differs", "2026-11-05"]);
      const extra = bankAccount([
        ["2026-11-02", -20],
        ["2026-11-05", -30],
        ["2026-11-09", -1],
      ]).file("2026-11-01", "2026-11-12");
      expect(await rejection(load(extra))).toEqual(["overlap_differs", "2026-11-09"]);
      await unchanged();
    });

    it("a broken balance chain", async () => {
      const s = bank.file("2026-11-01", "2026-11-12", { openingPaise: 1 });
      expect(await rejection(load(s))).toEqual(["balance_chain", undefined]);
      await unchanged();
    });
  });

  it("a skipped period imports fine and is reported as a gap", async () => {
    const bank = bankAccount([
      ["2026-11-02", -20],
      ["2026-11-10", -30],
      ["2026-11-20", -40],
    ]);
    await load(bank.file("2026-11-01", "2026-11-07"));
    const r = await load(bank.file("2026-11-15", "2026-11-25"));
    expect(r.gaps).toEqual([{ from: "2026-11-08", to: "2026-11-14" }]);
    expect((await load(bank.file("2026-11-08", "2026-11-14"))).gaps).toEqual([]);
  });

  it("two imports at once still store each line once", async () => {
    const s = bankAccount([
      ["2026-11-02", -20],
      ["2026-11-03", -20],
    ]).file("2026-11-01", "2026-11-10");
    const [a, b] = await Promise.all([load(s), load(s)]);
    expect((a?.counts.added ?? 0) + (b?.counts.added ?? 0)).toBe(2);
    expect(await active()).toHaveLength(2);
  });

  it("audits the import, and every change to an entry, as the script", async () => {
    const t = await log(5, 20);
    await load(
      bankAccount([
        ["2026-11-05", -20],
        ["2026-11-06", -30],
      ]).file("2026-11-01", "2026-11-10"),
    );
    const rows = await db.select().from(auditLog).where(eq(auditLog.actor, "script"));
    expect(rows.map((r) => [r.entityType, r.action])).toEqual([
      ["statement_import", "import"],
      ["transaction", "update"],
      ["transaction", "create"],
    ]);
    expect(rows[1]?.entityId).toBe(t.id);
    expect(JSON.stringify(rows)).not.toMatch(/SHOP|shop123/);
  });

  it("imports a full year of lines in reasonable time", async () => {
    const bank = bankAccount(
      Array.from({ length: 650 }, (_, i) => [
        new Date(Date.UTC(2026, 3, 1 + Math.floor(i / 3))).toISOString().slice(0, 10),
        i % 4 === 0 ? 500 : -(100 + i),
        { payee: `SHOP ${i % 40}` },
      ]),
      100_000,
    );
    const started = Date.now();
    const r = await load(bank.file("2026-04-01", "2026-11-13"));
    expect(r.counts.added).toBe(650);
    expect(Date.now() - started).toBeLessThan(20_000);
    const linked = await db
      .select({ id: transactions.id })
      .from(transactions)
      .innerJoin(statementLines, and(eq(statementLines.transactionId, transactions.id)));
    expect(linked).toHaveLength(650);
  }, 30_000);

  describe("entries logged or corrected after the import", () => {
    const bank = bankAccount([
      ["2026-11-03", -999],
      ["2026-11-07", -80, { payee: "ROHIT K", upiId: "rohit" }],
      ["2026-11-09", -50],
    ]);
    const file = () => bank.file("2026-11-01", "2026-11-12");
    const copyOf = async (rupees: number) =>
      (await active()).find((t) => t.source === "statement" && t.amountPaise === rupees * 100);
    const sourcesOf = async (rupees: number) =>
      (await active()).filter((t) => t.amountPaise === rupees * 100).map((t) => t.source);

    it("a corrected date links the entry and undoes the copy", async () => {
      await log(2, 5);
      const mine = await log(12, 80, { note: "lunch" });
      await load(file());
      expect(await sourcesOf(80)).toEqual(["statement", "manual"]); // counted twice

      const copy = await copyOf(80);
      await repo.update(copy?.id as string, { categoryId: catId.groceries }, "bot");
      await repo.update(mine.id, { occurredAt: on(7) }, "bot");
      expect(await reconciler.settle()).toBe(1);

      expect(await sourcesOf(80)).toEqual(["manual"]);
      expect(await repo.get(mine.id)).toMatchObject({
        note: "lunch",
        category: { slug: "groceries" },
        payeeName: "ROHIT K",
        payeeFromBank: true,
        refNo: expect.any(String),
      });
      expect((await repo.get(copy?.id as string))?.deletedAt).toBeInstanceOf(Date);
      expect((await queries.status()).unexplained.undone.count).toBe(0);

      // Settled: running it again or importing the file again changes nothing.
      expect(await reconciler.settle()).toBe(0);
      expect((await load(file())).counts).toMatchObject({ known: 3, added: 0, matched: 0 });
      expect(await sourcesOf(80)).toEqual(["manual"]);
    });

    it("opening /review is enough for entries corrected earlier", async () => {
      const mine = await log(12, 80);
      await load(file());
      await repo.update(mine.id, { occurredAt: on(7) }, "bot");
      await queries.nextReview();
      expect(await sourcesOf(80)).toEqual(["manual"]);
    });

    it("so does a corrected amount, and a payment logged late, even an old one", async () => {
      const typo = await log(9, 500);
      await load(file());
      await repo.update(typo.id, { amountPaise: 5_000 }, "bot");
      await log(7, 80);
      await log(3, 999); // history until now
      expect(await reconciler.settle()).toBe(3);
      expect((await active()).map((t) => t.source)).toEqual(["manual", "manual", "manual"]);
      const lines = await db.select().from(statementLines);
      expect(lines.every((l) => l.state === "matched" && !l.isHistory)).toBe(true);
    });

    it("keeps the owner's category over the one on the copy", async () => {
      const mine = await log(12, 80, { categoryId: catId.eating_out });
      await load(file());
      await repo.update((await copyOf(80))?.id as string, { categoryId: catId.groceries }, "bot");
      await repo.update(mine.id, { occurredAt: on(7) }, "bot");
      await reconciler.settle();
      expect((await repo.get(mine.id))?.category?.slug).toBe("eating_out");
    });

    it("links the line when the owner already undid the copy", async () => {
      const mine = await log(12, 80);
      await load(file());
      await repo.softDelete((await copyOf(80))?.id as string, "bot");
      await repo.update(mine.id, { occurredAt: on(7) }, "bot");
      expect((await queries.status()).unexplained.undone.count).toBe(1);
      expect(await reconciler.settle()).toBe(1);
      expect((await queries.status()).unexplained.undone.count).toBe(0);
      expect(await sourcesOf(80)).toEqual(["manual"]);
    });

    it("never overrides 'separate' or 'keep'", async () => {
      await log(12, 5);
      const apart = await log(4, 80); // 3 days from the bank's line
      const odd = await log(5, 333);
      await load(bank.file("2026-11-01", "2026-11-20"));
      for (let items = await openItems(); items.length > 0; items = await openItems()) {
        const item = items[0];
        const a = item?.kind === "confirm_match" ? "separate" : "keep";
        await reconciler.resolve(item?.id as string, a, "bot");
      }
      await repo.update(apart.id, { occurredAt: on(7) }, "bot");
      await repo.update(odd.id, { amountPaise: 5_000, occurredAt: on(9) }, "bot");
      expect(await reconciler.settle()).toBe(0);
      expect(await sourcesOf(80)).toEqual(["statement", "manual"]);
    });

    it("a day apart links only when the bank has shown all of the entry's day", async () => {
      await log(1, 5);
      await load(bank.file("2026-11-01", "2026-11-07", { lastDayPartial: true }));
      const mine = await log(8, 80); // not covered: its own line may still come
      expect(await reconciler.settle()).toBe(0);
      await load(file()); // 8 Nov is covered now, and has no line of its own
      expect(await sourcesOf(80)).toEqual(["manual"]);
      expect((await repo.get(mine.id))?.refNo).not.toBeNull();
    });

    it("leaves pairs further apart to /review", async () => {
      await load(file());
      await log(10, 80);
      expect(await reconciler.settle()).toBe(0);
      expect(await sourcesOf(80)).toEqual(["statement", "manual"]);
    });

    it("identical payments the bank lists separately all stay", async () => {
      for (let i = 0; i < 3; i++) await log(9, 20);
      const seven = Array.from({ length: 7 }, (): [string, number] => ["2026-11-09", -20]);
      await load(bankAccount(seven).file("2026-11-01", "2026-11-12"));
      expect(await reconciler.settle()).toBe(0);
      expect(await active()).toHaveLength(7);
    });

    it("ignores copies hidden by /delete_all, whose undo brings them back", async () => {
      await load(file());
      const { batchId } = await repo.softDeleteAll("bot");
      await log(7, 80);
      expect(await reconciler.settle()).toBe(0);
      await repo.restoreAll(batchId, "bot");
      expect(await reconciler.settle()).toBe(1);
      expect(await sourcesOf(80)).toEqual(["manual"]);
    });

    it("doesn't wait for a running import", async () => {
      await load(file());
      await log(7, 80);
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(4201, hashtext(${USER_A.id}))`);
        expect(await reconciler.settle()).toBe(0);
      });
      expect(await reconciler.settle()).toBe(1);
    });

    it("isn't held up by another user's import (D-047)", async () => {
      await load(file());
      await log(7, 80);
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(4201, hashtext(${USER_B.id}))`);
        expect(await reconciler.settle()).toBe(1);
      });
    });
  });

  describe("what's left to look at", () => {
    const none = { count: 0, totalPaise: 0 };

    it("is empty before anything happens", async () => {
      expect(await queries.status()).toEqual({
        lastImportAt: null,
        coveredUpTo: null,
        gaps: [],
        unexplained: { undone: none, held: none, missing: none },
      });
      expect(await queries.nextReview()).toEqual({ remaining: 0, card: null });
      expect(await queries.sources()).toEqual([
        { source: "manual", enabled: true, lastSeenAt: null },
        { source: "statement", enabled: true, lastSeenAt: null },
        { source: "screenshot", enabled: true, lastSeenAt: null },
        { source: "sms", enabled: false, lastSeenAt: null },
        { source: "email", enabled: false, lastSeenAt: null },
        { source: "notification", enabled: false, lastSeenAt: null },
      ]);
    });

    it("asks questions first, then for categories, and never about history", async () => {
      const food = catId.groceries;
      const missing = await log(4, 70, { categoryId: food });
      const apart = await log(8, 300, { categoryId: food });
      await load(
        bankAccount([
          ["2026-11-02", -999], // history
          ["2026-11-09", -40, { payee: null, upiId: null }],
          ["2026-11-10", -50, { payee: null, upiId: null }],
          ["2026-11-11", -300], // 3 days from the entry on the 8th
        ]).file("2026-11-01", "2026-11-20"),
      );

      const first = await queries.nextReview();
      expect(first).toMatchObject({
        remaining: 4,
        card: { type: "not_in_statement", transaction: { id: missing.id } },
      });
      expect((await queries.status()).unexplained).toEqual({
        undone: none,
        held: { count: 1, totalPaise: 30_000 },
        missing: { count: 1, totalPaise: 7_000 },
      });

      await reconciler.resolve((first.card as { id: string }).id, "cash", "bot");
      const second = await queries.nextReview();
      expect(second).toMatchObject({
        remaining: 3,
        card: {
          type: "confirm_match",
          line: { date: "2026-11-11", direction: "debit", amountPaise: 30_000 },
          transaction: { id: apart.id },
        },
      });

      await reconciler.resolve((second.card as { id: string }).id, "same", "bot");
      const third = await queries.nextReview();
      expect(third).toMatchObject({
        remaining: 2,
        card: { type: "needs_category", transaction: { amountPaise: 4_000 } },
      });

      // Skip moves past a card without changing it.
      const skipped = (third.card as { transaction: TransactionView }).transaction;
      const fourth = await queries.nextReview(skipped.id);
      expect(fourth).toMatchObject({
        remaining: 1,
        card: { type: "needs_category", transaction: { amountPaise: 5_000 } },
      });
      const last = (fourth.card as { transaction: TransactionView }).transaction;
      expect(await queries.nextReview(last.id)).toEqual({ remaining: 0, card: null });
      expect((await queries.nextReview()).remaining).toBe(2);

      const status = await queries.status();
      expect(status).toMatchObject({
        coveredUpTo: "2026-11-20",
        gaps: [],
        unexplained: { undone: none, held: none, missing: none },
      });
      expect(status.lastImportAt).toBeInstanceOf(Date);
    });

    it("marks payees that came from the bank, also on entries the owner logged", async () => {
      const blank = await log(5, 80);
      const typed = await log(6, 90, { payeeName: "Rohit K" });
      const bank = { payee: "ROHIT K", upiId: null };
      await load(
        bankAccount([
          ["2026-11-05", -80, bank],
          ["2026-11-06", -90, bank],
          ["2026-11-07", -100, bank],
        ]).file("2026-11-01", "2026-11-10"),
      );
      expect(await repo.get(blank.id)).toMatchObject({
        source: "manual",
        payeeName: "ROHIT K",
        payeeFromBank: true,
      });
      expect(await repo.get(typed.id)).toMatchObject({
        payeeName: "Rohit K",
        payeeFromBank: false,
      });
      const added = (await active()).find((t) => t.source === "statement");
      expect(added?.payeeFromBank).toBe(true);
    });

    it("returns the entry with an answer, and says when it was already answered", async () => {
      const entry = await log(5, 80);
      await load(bankAccount([["2026-11-02", -10]]).file("2026-11-01", "2026-11-20"));
      const [item] = await openItems();
      const id = item?.id as string;
      const first = await reconciler.resolve(id, "duplicate", "bot");
      expect(first).toMatchObject({ changed: true, transaction: { id: entry.id } });
      expect(first.transaction.deletedAt).toBeInstanceOf(Date);
      expect((await reconciler.resolve(id, "keep", "bot")).changed).toBe(false);
    });

    it("counts a bank line as unexplained once its entry is undone", async () => {
      const entry = await log(5, 80);
      await load(bankAccount([["2026-11-05", -80]]).file("2026-11-01", "2026-11-10"));
      await repo.softDelete(entry.id, "bot");
      expect((await queries.status()).unexplained.undone).toEqual({ count: 1, totalPaise: 8_000 });
      expect(await queries.nextReview()).toEqual({ remaining: 0, card: null });
    });

    it("reports days no file covers", async () => {
      const account = bankAccount([
        ["2026-11-02", -10],
        ["2026-11-07", -20], // in neither file, so the balances differ
      ]);
      await load(account.file("2026-11-01", "2026-11-05"));
      await load(account.file("2026-11-10", "2026-11-15"));
      expect((await queries.status()).gaps).toEqual([{ from: "2026-11-06", to: "2026-11-09" }]);
      const statement = (await queries.sources()).find((s) => s.source === "statement");
      expect(statement?.lastSeenAt).toBeInstanceOf(Date);
    });
  });
});
