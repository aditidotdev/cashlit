import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { auditLog, ingestionIssues, notifications, payees, transactions } from "../src/db/schema";
import type { ParsedScreenshot, PaymentFields } from "../src/ingest/parser";
import { createScreenshotIngest, type ScreenshotIngest } from "../src/ingest/screenshot";
import { createLedgerRepo, type LedgerRepo, type NewTransaction } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { createNotifier, type Notifier } from "../src/notifications";
import { createReconciler, type Reconciler } from "../src/reconcile";
import { createReconcileQueries, type ReconcileQueries } from "../src/reconcile/queries";
import { bankAccount } from "./helpers/bank-file";
import { ME, openTestDb, resetLedger, testDbUrl } from "./helpers/test-db";

const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
const config = loadAppConfig();
const REF = "634812345678";
const now = new Date("2026-11-30T06:00:00Z");

describe.skipIf(!testDbUrl)("screenshots (Postgres)", () => {
  let conn: { db: Db; close: () => Promise<void> };
  let db: Db;
  let repo: LedgerRepo;
  let reconciler: Reconciler;
  let queries: ReconcileQueries;
  let notifier: Notifier;
  let screenshots: ScreenshotIngest;
  /** What the parser says about the next image. */
  let parsed: ParsedScreenshot;

  const fields = (over: Partial<PaymentFields> = {}): PaymentFields => ({
    amountPaise: 25_000,
    direction: "debit",
    occurredAt: "2026-11-05T08:35:00Z",
    refNo: REF,
    payee: "ROHIT KUMAR",
    note: "chai",
    ...over,
  });
  const share = (over: Partial<PaymentFields> = {}, image = "image") => {
    parsed = { ok: true, fields: fields(over) };
    return screenshots.ingest(Buffer.from(image), "api");
  };
  const shareUnreadable = (image = "image") => {
    parsed = { ok: false, reason: "no_reference", fields: { ...fields(), refNo: null } };
    return screenshots.ingest(Buffer.from(image), "api");
  };
  const log = async (over: Partial<NewTransaction> = {}) =>
    (
      await repo.create(
        {
          amountPaise: 25_000,
          direction: "debit",
          occurredAt: new Date("2026-11-05T12:00:00Z"),
          paymentMethod: "upi",
          ...over,
        },
        "bot",
      )
    ).transaction;
  const statement = (refNo: string | null = REF) =>
    bankAccount([["2026-11-05", -250, { payee: "ROHIT K", refNo }]]).file(
      "2026-11-01",
      "2026-11-10",
    );
  const load = (refNo?: string | null) =>
    reconciler.importStatement(statement(refNo), "script", { now });

  beforeAll(async () => {
    conn = await openTestDb();
    db = conn.db;
    repo = createLedgerRepo(db, cipher, config, ME);
    reconciler = createReconciler(db, cipher, config, ME);
    queries = createReconcileQueries(db, cipher, config, ME);
    notifier = createNotifier(db, cipher, config, ME);
    screenshots = createScreenshotIngest(db, cipher, config, async () => parsed, ME);
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(db);
    await syncReferenceData(db, config);
  });

  it("adds the payment at once and tells the owner, at any hour", async () => {
    expect(await share()).toEqual({ result: "saved" });
    const [entry, ...others] = await repo.exportRows();
    expect(others).toEqual([]);
    expect(entry).toMatchObject({
      amountPaise: 25_000,
      direction: "debit",
      occurredAt: new Date("2026-11-05T08:35:00Z"),
      paymentMethod: "upi",
      account: { slug: "sbi_savings" },
      source: "screenshot",
      refNo: REF,
      payeeName: "ROHIT KUMAR",
      payeeFromBank: true,
      note: "chai",
      category: { slug: "eating_out" }, // from the note
      status: "confirmed",
    });

    const [news] = await notifier.instant();
    expect(news).toMatchObject({
      kind: "screenshot_saved",
      typedToo: false,
      transaction: { id: entry?.id },
    });
    await notifier.markSent(news?.id as number);
    expect(await notifier.instant()).toEqual([]);
    expect((await queries.nextReview()).card).toBeNull();
    const seen = (await queries.sources()).find((s) => s.source === "screenshot");
    expect(seen).toMatchObject({ enabled: true, lastSeenAt: expect.any(Date) });
  });

  it("keeps names, notes and images out of the database in plain text", async () => {
    await share();
    await shareUnreadable("second");
    for (const table of [transactions, payees, notifications, ingestionIssues, auditLog]) {
      const text = JSON.stringify(await db.select().from(table));
      expect(text).not.toMatch(/ROHIT|chai|"second"/);
    }
  });

  it("never adds the same UPI ID twice, even at the same moment", async () => {
    parsed = { ok: true, fields: fields() };
    const results = await Promise.all(
      ["a", "b", "c"].map((i) => screenshots.ingest(Buffer.from(i), "api")),
    );
    expect(results.map((r) => r.result).sort()).toEqual(["duplicate", "duplicate", "saved"]);
    expect(await repo.countActive()).toBe(1);
    expect((await notifier.instant()).map((n) => n.kind).sort()).toEqual([
      "screenshot_known",
      "screenshot_known",
      "screenshot_saved",
    ]);
  });

  it("still knows the payment after its amount was corrected or it was undone", async () => {
    await share();
    const [entry] = await repo.exportRows();
    const id = entry?.id as string;
    await repo.update(id, { amountPaise: 20_000 }, "bot");
    expect(await share()).toEqual({ result: "duplicate" });
    await repo.softDelete(id, "bot");
    expect(await share()).toEqual({ result: "duplicate" });
    expect(await repo.countActive()).toBe(0);
    expect((await notifier.instant()).at(-1)).toMatchObject({
      kind: "screenshot_known",
      transaction: { id, deletedAt: expect.any(Date) },
    });
  });

  it("a refund with the same reference is another payment", async () => {
    await share();
    expect(await share({ direction: "credit" })).toEqual({ result: "saved" });
    expect(await repo.countActive()).toBe(2);
  });

  it("points out an entry typed by hand, and keeps both", async () => {
    await log({ note: "tea" });
    await log({ amountPaise: 30_000 });
    await share();
    expect((await notifier.instant())[0]).toMatchObject({ typedToo: true });
    expect(await repo.countActive()).toBe(3);
  });

  it("another day, amount or direction is not the same payment", async () => {
    await log({ occurredAt: new Date("2026-11-04T12:00:00Z") });
    await log({ amountPaise: 24_900 });
    await log({ direction: "credit" });
    await log({ paymentMethod: "cash" });
    await share();
    expect((await notifier.instant())[0]).toMatchObject({ typedToo: false });
  });

  describe("with the bank statement", () => {
    it("shared first: the bank's line links to it", async () => {
      await log({ paymentMethod: "cash", occurredAt: new Date("2026-11-01T06:00:00Z") });
      await share();
      const report = await load();
      expect(report.counts).toMatchObject({ matched: 1, added: 0, held: 0 });
      const [, entry] = await repo.exportRows();
      // Its own time, payee and note stay: the bank only knows the day and a cut-off name.
      expect(entry).toMatchObject({
        source: "screenshot",
        payeeName: "ROHIT KUMAR",
        note: "chai",
        occurredAt: new Date("2026-11-05T08:35:00Z"),
      });
    });

    it("imported first: nothing is added", async () => {
      await log({ paymentMethod: "cash", occurredAt: new Date("2026-11-01T06:00:00Z") });
      await load();
      expect(await share()).toEqual({ result: "duplicate" });
      expect(await repo.countActive()).toBe(2);
    });

    it("imported first without a reference: counted once", async () => {
      await log({ paymentMethod: "cash", occurredAt: new Date("2026-11-01T06:00:00Z") });
      await load(null);
      expect(await share()).toEqual({ result: "saved" });
      const entries = await repo.exportRows();
      expect(entries.map((e) => e.source)).toEqual(["manual", "screenshot"]);
      expect((await load(null)).counts).toMatchObject({ known: 1, added: 0 });
    });

    it("shared while its line waits for an answer: counted once after 'separate'", async () => {
      // Typed for the 2nd: 3 days from the bank's line, so the import asks.
      const typed = await log({ occurredAt: new Date("2026-11-02T12:00:00Z") });
      await load();
      const { card } = await queries.nextReview();
      expect(card).toMatchObject({ type: "confirm_match", transaction: { id: typed.id } });
      await share();
      await reconciler.resolve(card?.type === "confirm_match" ? card.id : "", "separate", "bot");
      await reconciler.settle();
      const active = await repo.exportRows();
      expect(active.map((e) => e.source)).toEqual(["manual", "screenshot"]);
    });
  });

  describe("when it can't be read", () => {
    it("adds nothing, asks in /review, and tells the owner why", async () => {
      expect(await shareUnreadable()).toEqual({ result: "review", reason: "no_reference" });
      expect(await repo.countActive()).toBe(0);
      const known = {
        reason: "no_reference",
        amountPaise: 25_000,
        occurredAt: new Date("2026-11-05T08:35:00Z"),
      };
      expect(await notifier.instant()).toEqual([
        { id: expect.any(Number), kind: "screenshot_unread", ...known },
      ]);
      const { remaining, card } = await queries.nextReview();
      expect(remaining).toBe(1);
      expect(card).toMatchObject({ type: "unread_screenshot", ...known });

      const id = card?.type === "unread_screenshot" ? card.id : "";
      expect(await screenshots.dismiss(id, "bot")).toEqual({ changed: true });
      expect(await screenshots.dismiss(id, "bot")).toEqual({ changed: false });
      expect((await queries.nextReview()).card).toBeNull();
      await expect(
        screenshots.dismiss("0b6c5a3e-6f1d-4c1e-9a43-1f2d3c4b5a69", "bot"),
      ).rejects.toMatchObject({ code: "not_found" });
    });

    it("the same image again is one question, closed once it can be read", async () => {
      await shareUnreadable();
      await shareUnreadable();
      await shareUnreadable("another");
      expect(await db.select().from(ingestionIssues)).toHaveLength(2);
      await share();
      const rows = await db.select().from(ingestionIssues);
      expect(rows.map((r) => r.resolution).sort()).toEqual(["retried", null].sort());
    });

    it.each([
      ["a date in the future", { occurredAt: "2099-01-01T00:00:00Z" }, "no_date"],
      ["an amount over the limit", { amountPaise: 999_999_999_999 }, "no_amount"],
    ])("asks about %s too", async (_label, over, reason) => {
      expect(await share(over)).toEqual({ result: "review", reason });
      expect(await repo.countActive()).toBe(0);
    });

    it("the record can't be deleted", async () => {
      await shareUnreadable();
      await expect(db.delete(ingestionIssues)).rejects.toThrow();
      await expect(
        db.update(ingestionIssues).set({ resolution: "dismissed" }).where(sql`true`),
      ).rejects.toThrow();
    });
  });

  it("every change is in the audit log", async () => {
    await shareUnreadable();
    await share();
    const rows = await db
      .select({ action: auditLog.action, actor: auditLog.actor })
      .from(auditLog)
      .where(eq(auditLog.entityType, "ingestion_issue"));
    expect(rows).toEqual([
      { action: "create", actor: "api" },
      { action: "update", actor: "api" },
    ]);
  });
});
