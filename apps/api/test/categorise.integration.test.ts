import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { auditLog, categories, categoryGuesses, payees } from "../src/db/schema";
import type { ParsedScreenshot } from "../src/ingest/parser";
import { createScreenshotIngest, type ScreenshotIngest } from "../src/ingest/screenshot";
import { createLedgerRepo, type LedgerRepo, type NewTransaction } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { createReconciler, type Reconciler } from "../src/reconcile";
import { createReconcileQueries, type ReconcileQueries } from "../src/reconcile/queries";
import { bankAccount } from "./helpers/bank-file";
import { ME, openTestDb, resetLedger, testDbUrl } from "./helpers/test-db";

const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
const config = loadAppConfig();
const now = new Date("2026-11-30T06:00:00Z");

describe.skipIf(!testDbUrl)("filing without asking (Postgres)", () => {
  let conn: { db: Db; close: () => Promise<void> };
  let db: Db;
  let repo: LedgerRepo;
  let reconciler: Reconciler;
  let queries: ReconcileQueries;
  let screenshots: ScreenshotIngest;
  let parsed: ParsedScreenshot;
  const catId: Record<string, number> = {};
  const cat = (slug: string) => catId[slug] as number;

  beforeAll(async () => {
    conn = await openTestDb();
    db = conn.db;
    repo = createLedgerRepo(db, cipher, config, ME);
    reconciler = createReconciler(db, cipher, config, ME);
    queries = createReconcileQueries(db, cipher, config, ME);
    screenshots = createScreenshotIngest(db, cipher, config, async () => parsed, ME);
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(db);
    await syncReferenceData(db, config);
    for (const c of await db.select().from(categories)) catId[c.slug] = c.id;
  });

  /** A payment shared as a screenshot on this November day. Returns the entry. */
  let shared = 0;
  const share = async (
    day: number,
    payee: string | null,
    note: string | null = null,
    refNo = String(700_000_000_000 + ++shared),
  ) => {
    parsed = {
      ok: true,
      fields: {
        amountPaise: 10_000 + day,
        direction: "debit",
        occurredAt: `2026-11-${String(day).padStart(2, "0")}T09:30:00Z`,
        refNo,
        payee,
        note,
      },
    };
    await screenshots.ingest(Buffer.from(`image ${++shared}`), "api");
    const entry = (await repo.exportRows()).find((t) => t.refNo === refNo);
    if (!entry) throw new Error("not saved");
    return entry;
  };
  const log = async (day: number, over: Partial<NewTransaction> = {}) =>
    (
      await repo.create(
        {
          amountPaise: 5_000,
          direction: "debit",
          occurredAt: new Date(Date.UTC(2026, 10, day, 9, 30)),
          paymentMethod: "cash",
          ...over,
        },
        "bot",
      )
    ).transaction;
  const pick = async (id: string, slug: string) => {
    await repo.update(id, { categoryId: cat(slug) }, "bot");
    await reconciler.settle();
  };
  const filed = async (id: string) => {
    const t = await repo.get(id);
    return [t?.category?.slug ?? null, t?.status];
  };
  const guessOf = async (id: string) =>
    (await db.select().from(categoryGuesses).where(eq(categoryGuesses.transactionId, id)))[0];

  describe("a screenshot", () => {
    it("the note wins over the merchant's name", async () => {
      const t = await share(1, "Blinkit", "makeup");
      expect([t.category?.slug, t.status]).toEqual(["personal_care", "confirmed"]);
      expect((await queries.nextReview()).card).toBeNull();
    });

    it("with only the merchant's name: filed, and shown in the review", async () => {
      const t = await share(1, "Blinkit");
      expect([t.category?.slug, t.status]).toEqual(["groceries", "unconfirmed"]);
      expect(await queries.nextReview()).toMatchObject({
        remaining: 1,
        card: { type: "check_category", transaction: { id: t.id } },
      });
    });

    it("an unknown shop waits; filing it once files the next one", async () => {
      const first = await share(1, "Sharma Store");
      const second = await share(2, "Sharma Store");
      expect(await filed(first.id)).toEqual([null, "unconfirmed"]);
      await pick(first.id, "groceries");
      expect(await filed(second.id)).toEqual(["groceries", "unconfirmed"]);
      const third = await share(3, "Sharma Store");
      expect([third.category?.slug, third.status]).toEqual(["groceries", "unconfirmed"]);
    });

    it("another payee isn't affected", async () => {
      const first = await share(1, "Sharma Store");
      const other = await share(2, "Verma Store");
      await pick(first.id, "groceries");
      expect(await filed(other.id)).toEqual([null, "unconfirmed"]);
    });
  });

  describe("payee memory", () => {
    it("stops asking after three equal answers, also about earlier guesses", async () => {
      const ids: string[] = [];
      for (let day = 1; day <= 5; day++) ids.push((await share(day, "Sharma Store")).id);
      const [a, b, c, d, e] = ids as [string, string, string, string, string];
      await pick(a, "groceries");
      await pick(b, "groceries"); // "yes, right"
      expect(await filed(d)).toEqual(["groceries", "unconfirmed"]);
      await pick(c, "groceries");
      expect(await filed(d)).toEqual(["groceries", "confirmed"]);
      expect(await filed(e)).toEqual(["groceries", "confirmed"]);
      expect((await queries.nextReview()).card).toBeNull();
      expect((await guessOf(b))?.outcome).toBe("confirmed");
      expect((await guessOf(d))?.outcome).toBe("open");
    });

    it("doesn't learn from its own guesses", async () => {
      const first = await share(1, "Sharma Store");
      await pick(first.id, "groceries");
      for (let day = 2; day <= 6; day++) {
        // However many it files itself, there is still only one answer.
        expect((await share(day, "Sharma Store")).status).toBe("unconfirmed");
      }
    });

    it("a different answer makes the payee mixed, and five equal ones settle it again", async () => {
      const answer = async (day: number, slug: string) =>
        pick((await share(day, "Sharma Store")).id, slug);
      await answer(1, "groceries");
      await answer(2, "shopping");
      expect((await share(3, "Sharma Store")).category).toBeNull();
      for (let day = 4; day <= 7; day++) await answer(day, "shopping");
      const latest = await share(8, "Sharma Store");
      expect([latest.category?.slug, latest.status]).toEqual(["shopping", "confirmed"]);
    });

    it("follows corrections, undo and restore", async () => {
      const first = await share(1, "Sharma Store");
      await pick(first.id, "groceries");
      await pick(first.id, "shopping"); // a wrong tap, fixed
      expect((await share(2, "Sharma Store")).category?.slug).toBe("shopping");

      await repo.softDelete(first.id, "bot");
      expect((await share(3, "Sharma Store")).category).toBeNull();
      await repo.restore(first.id, "bot");
      await reconciler.settle();
      expect((await share(4, "Sharma Store")).category?.slug).toBe("shopping");
    });

    it("an answer beats the merchant's name", async () => {
      await pick((await share(1, "Blinkit")).id, "shopping");
      expect((await share(2, "Blinkit")).category?.slug).toBe("shopping");
    });

    it("keeps money in and money out apart", async () => {
      await pick((await share(1, "Rohit Kumar")).id, "eating_out");
      const back = await log(2, {
        direction: "credit",
        bankPayee: { name: "Rohit Kumar", upiId: null },
      });
      await reconciler.settle();
      expect(await filed(back.id)).toEqual([null, "unconfirmed"]);
    });

    it("works for names typed in the chat", async () => {
      await log(1, { payeeName: "Rohit", categoryId: cat("entertainment") });
      const t = await log(2, { payeeName: "rohit" });
      expect(await reconciler.settle()).toBe(1);
      expect(await filed(t.id)).toEqual(["entertainment", "unconfirmed"]);
    });
  });

  describe("what it leaves alone", () => {
    it("categories, split entries, undone entries, and entries it guessed before", async () => {
      const mine = await log(1, { categoryId: cat("shopping"), note: "chai" });
      const split = await log(2, {
        note: "chai",
        parts: [
          { amountPaise: 2_000, categoryId: cat("groceries"), label: "a" },
          { amountPaise: 3_000, categoryId: null, label: "b" },
        ],
      });
      const undone = await log(3, { note: "chai" });
      await repo.softDelete(undone.id, "bot");
      expect(await reconciler.settle()).toBe(0);
      expect(await filed(mine.id)).toEqual(["shopping", "confirmed"]);
      expect((await repo.get(split.id))?.category).toBeNull();

      const cleared = await share(4, null, "chai");
      await repo.update(cleared.id, { categoryId: null }, "bot");
      expect(await reconciler.settle()).toBe(0);
      expect((await guessOf(cleared.id))?.outcome).toBe("corrected");
    });
  });

  describe("outcomes", () => {
    it("records a correction, even after it was confirmed", async () => {
      const t = await share(1, "Blinkit");
      await repo.update(t.id, { categoryId: cat("groceries") }, "bot");
      expect((await guessOf(t.id))?.outcome).toBe("confirmed");
      await repo.update(t.id, { categoryId: cat("shopping") }, "bot");
      expect(await guessOf(t.id)).toMatchObject({
        outcome: "corrected",
        categoryId: cat("groceries"),
      });
      // Tapping the owner's own choice again doesn't make the old guess right.
      await repo.update(t.id, { categoryId: cat("shopping") }, "bot");
      expect((await guessOf(t.id))?.outcome).toBe("corrected");
    });

    it("splitting a guessed entry is a correction", async () => {
      const t = await share(1, "Blinkit");
      const half = (paise: number) => ({ amountPaise: paise, categoryId: null, label: null });
      await repo.update(t.id, { parts: [half(5_000), half(t.amountPaise - 5_000)] }, "bot");
      expect((await guessOf(t.id))?.outcome).toBe("corrected");
    });

    it("audits the filing as the system's, and can't be deleted", async () => {
      const t = await share(1, "Blinkit");
      const rows = await db.select().from(auditLog).where(eq(auditLog.entityId, t.id));
      expect(rows.map((r) => [r.action, r.actor])).toEqual([
        ["create", "api"],
        ["update", "system"],
      ]);
      await expect(db.delete(categoryGuesses)).rejects.toThrow();
    });
  });

  describe("the bank statement", () => {
    const REF = "812345678901";
    const bank = { payee: "SHARMA ST", upiId: "sharma99@ybl" };
    const load = (
      specs: Parameters<typeof bankAccount>[0],
      dryRun = false,
      [from, to] = ["2026-11-01", "2026-11-20"],
    ) => reconciler.importStatement(bankAccount(specs).file(from, to), "script", { now, dryRun });
    const statementEntry = async () =>
      (await repo.exportRows()).find((t) => t.source === "statement");

    it("shares memory between the bank's name and the screenshot's", async () => {
      await log(1);
      const t = await share(5, "Sharma Store", null, REF);
      await pick(t.id, "groceries");
      await load([
        ["2026-11-05", -100.05, { ...bank, refNo: REF }],
        ["2026-11-09", -70, bank], // never shared
      ]);
      const entry = await statementEntry();
      expect([entry?.category?.slug, entry?.status]).toEqual(["groceries", "unconfirmed"]);
      expect((await db.select().from(payees)).filter((p) => p.sameAsId !== null)).toHaveLength(1);
    });

    it("also when the statement came first", async () => {
      await log(1);
      await load([["2026-11-05", -100.05, { ...bank, refNo: REF }]]);
      await pick((await statementEntry())?.id as string, "groceries");
      await share(5, "Sharma Store", null, REF); // known already: adds nothing
      expect((await share(6, "Sharma Store")).category?.slug).toBe("groceries");
    });

    it("the same amount and day without the same reference proves nothing", async () => {
      await log(1);
      await share(5, "Sharma Store");
      await load([["2026-11-05", -100.05, { ...bank, refNo: null }]]);
      expect((await db.select().from(payees)).every((p) => p.sameAsId === null)).toBe(true);
    });

    it("files history too, without ever asking about it", async () => {
      await log(8);
      await load([["2026-11-02", -70, { payee: "BLINKIT" }]]);
      expect((await statementEntry())?.category?.slug).toBe("groceries");
      expect(await queries.nextReview()).toMatchObject({
        remaining: 1,
        card: { type: "needs_category" }, // the typed one
      });
    });

    it("a dry run files nothing", async () => {
      const t = await log(1, { note: "chai" });
      await load([["2026-11-05", -70, { payee: "BLINKIT" }]], true);
      expect(await filed(t.id)).toEqual([null, "unconfirmed"]);
      expect(await db.select().from(categoryGuesses)).toEqual([]);
    });

    it("a guess on the import's copy doesn't pass for the owner's answer", async () => {
      await log(1);
      await load([["2026-11-05", -70, { ...bank, payee: "BLINKIT" }]]);
      const typed = await log(5, { amountPaise: 7_000, paymentMethod: "upi" });
      await reconciler.settle();
      expect(await filed(typed.id)).toEqual(["groceries", "unconfirmed"]);
      expect((await guessOf(typed.id))?.outcome).toBe("open");
    });

    it("an answer given on the copy moves over, also over a guess", async () => {
      await log(1);
      await load([["2026-11-05", -70, { ...bank, payee: "BLINKIT" }]]);
      await pick((await statementEntry())?.id as string, "shopping");
      const typed = await log(12, { amountPaise: 7_000, paymentMethod: "upi", note: "chai" });
      await reconciler.settle();
      expect(await filed(typed.id)).toEqual(["eating_out", "confirmed"]);
      await repo.update(
        typed.id,
        { occurredAt: new Date("2026-11-05T09:30:00Z") }, // the date was wrong
        "bot",
      );
      await reconciler.settle();
      expect(await filed(typed.id)).toEqual(["shopping", "confirmed"]);
    });
  });

  describe("the review", () => {
    it("asks for missing categories first, then for guesses, and Skip moves through both", async () => {
      const guess1 = await share(1, "Blinkit");
      const unknown1 = await share(2, "Sharma Store");
      const guess2 = await share(3, "Zepto");
      const unknown2 = await share(4, "Verma Store");
      const seen: string[] = [];
      let after: string | undefined;
      for (let i = 0; i < 10; i++) {
        const { card, remaining } = await queries.nextReview(after);
        if (!card) break;
        if (card.type !== "needs_category" && card.type !== "check_category") throw new Error();
        expect(remaining).toBe(4 - i);
        seen.push(card.transaction.id);
        after = card.transaction.id;
      }
      expect(seen).toEqual([unknown1.id, unknown2.id, guess1.id, guess2.id]);
    });

    it("goes on to the guesses after the last missing category is filed", async () => {
      const unknown = await share(5, "Sharma Store");
      const guess = await share(1, "Blinkit");
      await pick(unknown.id, "health");
      expect((await queries.nextReview(unknown.id)).card).toMatchObject({
        type: "check_category",
        transaction: { id: guess.id },
      });
    });
  });
});
