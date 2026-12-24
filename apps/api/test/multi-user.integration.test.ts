import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { categories, payees, transactionParts, transactions } from "../src/db/schema";
import type { ParsedScreenshot } from "../src/ingest/parser";
import { createScreenshotIngest } from "../src/ingest/screenshot";
import { createQuickLogParser } from "../src/ledger/quicklog";
import { createLedgerRepo } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import type { Mailer } from "../src/mailer";
import { createNotifier } from "../src/notifications";
import { createPlansRepo } from "../src/plans";
import { createReconciler } from "../src/reconcile";
import { createReconcileQueries } from "../src/reconcile/queries";
import { createSettingsRepo } from "../src/settings";
import { createStatusRepo } from "../src/status";
import { createUsersRepo, requestUser, runAsUser, UserError } from "../src/users";
import { openTestDb, resetLedger, testDbUrl, USER_A, USER_B } from "./helpers/test-db";

/**
 * Two people on one server (D-047), through the real HTTP path and Postgres:
 * nothing one of them does may show up for, or change anything of, the other.
 */
describe.skipIf(!testDbUrl)("two users (Postgres)", () => {
  const TOKEN = "t".repeat(64);
  const NOW = new Date("2026-12-13T08:30:00Z"); // Sun 13 Dec 2026, 14:00 IST
  const config = loadAppConfig();
  const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
  const PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("image"),
  ]);
  const mailer: Mailer = { sendExport: async () => {} };
  let conn: { db: Db; close: () => Promise<void> };
  let app: ReturnType<typeof buildApp>;
  let parsed: ParsedScreenshot;
  let phone: { a: string; b: string };

  const as = (telegramId: number | string | null) => ({
    authorization: `Bearer ${TOKEN}`,
    "x-cashlit-actor": "bot",
    ...(telegramId === null ? {} : { "x-cashlit-user": String(telegramId) }),
  });
  const A = as(USER_A.telegramId);
  const B = as(USER_B.telegramId);

  const call = (
    headers: Record<string, string>,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown,
  ) =>
    app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const logAs = async (headers: Record<string, string>, text: string, clientRef?: string) => {
    const res = await call(headers, "POST", "/v1/quick-log", { text, clientRef });
    expect(res.statusCode).toBe(201);
    return res.json().transaction as { id: string };
  };
  const shareAs = (token: string) =>
    app.inject({
      method: "POST",
      url: "/v1/ingest/screenshot",
      payload: PNG,
      headers: { authorization: `Bearer ${token}`, "content-type": "image/png" },
    });

  beforeAll(async () => {
    conn = await openTestDb();
    app = buildApp({
      logger: createLogger("test", {
        level: "silent",
        destination: new Writable({ write: (_c, _e, cb) => cb() }),
      }),
      internalToken: TOKEN,
      users: createUsersRepo(conn.db),
      statusRepo: createStatusRepo(conn.db),
      ledger: {
        repo: createLedgerRepo(conn.db, cipher, config, requestUser),
        config,
        parseQuickLog: createQuickLogParser(config),
        now: () => NOW,
      },
      exports: { settings: createSettingsRepo(conn.db, cipher, requestUser), mailer },
      reconcile: {
        reconciler: createReconciler(conn.db, cipher, config, requestUser),
        queries: createReconcileQueries(conn.db, cipher, config, requestUser),
      },
      notifications: { notifier: createNotifier(conn.db, cipher, config, requestUser) },
      plans: { plans: createPlansRepo(conn.db, cipher, config, requestUser) },
      ingest: {
        enabled: true,
        screenshots: createScreenshotIngest(
          conn.db,
          cipher,
          config,
          async () => parsed,
          requestUser,
        ),
      },
    });
  });
  afterAll(async () => {
    await app?.close();
    await conn?.close();
  });
  beforeEach(async () => {
    await resetLedger(conn.db);
    await syncReferenceData(conn.db, config);
    const users = createUsersRepo(conn.db);
    phone = { a: await users.newIngestToken("a"), b: await users.newIngestToken("b") };
    parsed = {
      ok: true,
      fields: {
        amountPaise: 50_000,
        direction: "debit",
        occurredAt: "2026-12-12T08:35:00Z",
        refNo: "634812345678",
        payee: "ROHIT KUMAR",
        note: "rent share",
      },
    };
  });

  describe("who the API answers", () => {
    it("refuses a request that names nobody, or someone unknown", async () => {
      for (const who of [null, 999, "abc", "-111", "0", "111,222"]) {
        const res = await call(as(who), "GET", "/v1/transactions");
        expect([who, res.statusCode, res.json()]).toEqual([who, 403, { error: "unknown_user" }]);
      }
    });

    it("refuses a user who is turned off, and lets them back", async () => {
      const users = createUsersRepo(conn.db);
      await users.setDisabled("b", true);
      expect((await call(B, "GET", "/v1/transactions")).statusCode).toBe(403);
      expect((await shareAs(phone.b)).statusCode).toBe(401);
      await users.setDisabled("b", false);
      expect((await call(B, "GET", "/v1/transactions")).statusCode).toBe(200);
    });

    it("needs no user for the server's own status", async () => {
      expect((await call(as(null), "GET", "/v1/status")).statusCode).toBe(200);
    });

    it("never works for nobody, even if a route forgot to say who", () => {
      expect(() => requestUser()).toThrow("no user in scope");
      expect(runAsUser(USER_A.id, () => requestUser())).toBe(USER_A.id);
    });
  });

  describe("entries", () => {
    it("are seen, counted and totalled for their owner only", async () => {
      const mine = await logAs(A, "250 chai");
      await logAs(A, "100 auto");
      await logAs(B, "999 books");

      const listA = (await call(A, "GET", "/v1/transactions")).json().items;
      const listB = (await call(B, "GET", "/v1/transactions")).json().items;
      expect(listA).toHaveLength(2);
      expect(listB).toHaveLength(1);
      expect(listB[0].amountPaise).toBe(99_900);
      expect((await call(B, "GET", "/v1/transactions/count")).json()).toEqual({ count: 1 });

      const week = (h: Record<string, string>) =>
        call(h, "GET", "/v1/summary?period=week").then((r) => r.json().debit.totalPaise);
      expect(await week(A)).toBe(35_000);
      expect(await week(B)).toBe(99_900);

      // B can't read, change, undo or restore A's entry: to B it doesn't exist.
      const url = `/v1/transactions/${mine.id}`;
      expect((await call(B, "GET", url)).statusCode).toBe(404);
      expect((await call(B, "PATCH", url, { note: "mine now" })).statusCode).toBe(404);
      expect((await call(B, "DELETE", url)).statusCode).toBe(404);
      expect((await call(B, "POST", `${url}/restore`)).statusCode).toBe(404);
      const still = (await call(A, "GET", url)).json().transaction;
      expect([still.note, still.deleted]).toEqual(["chai", false]);
    });

    it("the same message key is a different entry for each user", async () => {
      const a = await logAs(A, "250 chai", "tg:1:1");
      const b = await logAs(B, "250 chai", "tg:1:1");
      expect(a.id).not.toBe(b.id);
      const again = await call(A, "POST", "/v1/quick-log", {
        text: "250 chai",
        clientRef: "tg:1:1",
      });
      expect([again.statusCode, again.json().transaction.id]).toEqual([200, a.id]);
    });

    it("the same payee name is a different payee for each user", async () => {
      await logAs(A, "250 to Rohit");
      await logAs(B, "300 to Rohit");
      const rows = await conn.db.select({ userId: payees.userId }).from(payees);
      expect(rows.map((r) => r.userId).sort()).toEqual([USER_A.id, USER_B.id]);
    });

    it("delete-all hides only the caller's entries, and only they can undo it", async () => {
      await logAs(A, "250 chai");
      await logAs(B, "999 books");
      const res = await call(B, "POST", "/v1/delete-all", { confirm: "DELETE ALL" });
      expect(res.statusCode).toBe(200);
      const { batchId, count } = res.json();
      expect(count).toBe(1);
      expect((await call(A, "GET", "/v1/transactions/count")).json()).toEqual({ count: 1 });
      expect((await call(A, "POST", "/v1/restore-all", { batchId })).json()).toEqual({ count: 0 });
      expect((await call(B, "POST", "/v1/restore-all", { batchId })).json()).toEqual({ count: 1 });
    });
  });

  describe("screenshots", () => {
    it("each phone token files for its own user, whatever else the request says", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/v1/ingest/screenshot",
        payload: PNG,
        // Naming B does nothing: the token is A's.
        headers: {
          ...as(USER_B.telegramId),
          authorization: `Bearer ${phone.a}`,
          "content-type": "image/png",
        },
      });
      expect(res.statusCode).toBe(201);
      expect((await call(A, "GET", "/v1/transactions/count")).json()).toEqual({ count: 1 });
      expect((await call(B, "GET", "/v1/transactions/count")).json()).toEqual({ count: 0 });
    });

    it("one UPI payment between the two is in both ledgers, not merged into one", async () => {
      // A pays B: both share a screenshot of the same payment, so the same UTR.
      expect((await shareAs(phone.a)).statusCode).toBe(201);
      parsed = parsed.ok ? { ok: true, fields: { ...parsed.fields, direction: "credit" } } : parsed;
      expect((await shareAs(phone.b)).statusCode).toBe(201);
      parsed = parsed.ok ? { ok: true, fields: { ...parsed.fields, direction: "debit" } } : parsed;
      // B shares it once more as money out: still not A's entry.
      expect((await shareAs(phone.b)).statusCode).toBe(201);
      expect((await shareAs(phone.a)).json()).toEqual({ result: "duplicate" });
      const rows = await conn.db.select({ userId: transactions.userId }).from(transactions);
      expect(rows.filter((r) => r.userId === USER_A.id)).toHaveLength(1);
      expect(rows.filter((r) => r.userId === USER_B.id)).toHaveLength(2);
    });

    it("the news about a screenshot goes to whoever shared it", async () => {
      await shareAs(phone.a);
      const news = (h: Record<string, string>) =>
        call(h, "GET", "/v1/notifications/due?scope=instant").then((r) => r.json().notifications);
      const forA = await news(A);
      expect(forA).toMatchObject([{ kind: "screenshot_saved" }]);
      expect(await news(B)).toEqual([]);
      // B can't mark A's message as sent.
      expect((await call(B, "POST", `/v1/notifications/${forA[0].id}/sent`)).statusCode).toBe(404);
      expect(await news(A)).toHaveLength(1);
    });

    it("an unreadable one waits in its sharer's /review only", async () => {
      parsed = {
        ok: false,
        reason: "no_reference",
        fields: { ...(parsed.ok ? parsed.fields : {}), refNo: null } as never,
      };
      expect((await shareAs(phone.a)).statusCode).toBe(202);
      const next = (h: Record<string, string>) =>
        call(h, "GET", "/v1/review/next").then((r) => r.json());
      const card = (await next(A)).card;
      expect(card.type).toBe("unread_screenshot");
      expect(await next(B)).toMatchObject({ remaining: 0, card: null });
      const dismiss = `/v1/review/issues/${card.id}/dismiss`;
      expect((await call(B, "POST", dismiss)).statusCode).toBe(404);
      expect((await call(A, "POST", dismiss)).json()).toEqual({ changed: true });
    });

    it("a phone token opens nothing else", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/v1/transactions",
        headers: { authorization: `Bearer ${phone.a}`, "x-cashlit-user": "111" },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe("budgets, bills and settings", () => {
    it("belong to one user", async () => {
      const [cat] = await conn.db
        .select()
        .from(categories)
        .where(eq(categories.slug, "eating_out"));
      const budgetUrl = `/v1/budgets/${cat?.id}`;
      expect((await call(A, "PUT", budgetUrl, { amountPaise: 300_000 })).statusCode).toBe(200);
      expect((await call(B, "GET", "/v1/budgets")).json().budgets).toEqual([]);
      expect((await call(B, "DELETE", budgetUrl)).json()).toMatchObject({ removed: false });
      expect((await call(A, "GET", "/v1/budgets")).json().budgets).toHaveLength(1);

      const bill = { name: "Rent", day: 5, noticeDays: 2, amountPaise: null, months: null };
      const created = (await call(A, "POST", "/v1/bills", bill)).json();
      expect((await call(B, "GET", "/v1/bills")).json().bills).toEqual([]);
      expect((await call(B, "PATCH", `/v1/bills/${created.id}`, { day: 6 })).statusCode).toBe(404);
      expect((await call(B, "DELETE", `/v1/bills/${created.id}`)).statusCode).toBe(404);

      await call(A, "PUT", "/v1/settings/export-email", { email: "a@example.com" });
      expect((await call(B, "GET", "/v1/settings/export-email")).json()).toEqual({ email: null });
    });
  });

  describe("the database itself", () => {
    it("won't let a row point at another user's row", async () => {
      const entry = await logAs(A, "250 chai");
      const err = await conn.db
        .insert(transactionParts)
        .values({ userId: USER_B.id, transactionId: entry.id, position: 1, amountPaise: 100 })
        .then(
          () => null,
          (e: { cause?: { constraint_name?: string } }) => e.cause?.constraint_name,
        );
      expect(err).toBe("transaction_parts_transaction_same_user_fk");
    });

    it("keeps every user's rows when the other user's are counted", async () => {
      await logAs(A, "250 chai");
      await logAs(B, "100 tea");
      const [row] = await conn.db.execute<{ n: string }>(
        sql`select count(distinct user_id) as n from transactions`,
      );
      expect(Number(row?.n)).toBe(2);
    });
  });

  describe("the users script's rules", () => {
    it("refuses bad labels and a Telegram ID someone already has", async () => {
      const users = createUsersRepo(conn.db);
      const code = (p: Promise<unknown>) =>
        p.then(
          () => "ok",
          (e: unknown) => (e instanceof UserError ? e.code : "other"),
        );
      expect(await code(users.add(333, "Brother"))).toBe("invalid_label");
      expect(await code(users.add(0, "c"))).toBe("invalid_telegram_id");
      expect(await code(users.add(USER_A.telegramId, "c"))).toBe("taken");
      expect(await code(users.add(333, "a"))).toBe("taken");
      expect(await code(users.claim("a", 444))).toBe("taken");
      expect(await code(users.add(333, "c"))).toBe("ok");
      expect(await users.idForTelegram(333)).not.toBeNull();
    });

    it("a new phone token replaces the old one", async () => {
      const users = createUsersRepo(conn.db);
      const fresh = await users.newIngestToken("a");
      expect(await users.idForIngestToken(phone.a)).toBeNull();
      expect(await users.idForIngestToken(fresh)).toBe(USER_A.id);
    });
  });
});
