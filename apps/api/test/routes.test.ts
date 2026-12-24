import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { LedgerError } from "../src/ledger/repo";
import {
  fakeExportDeps,
  fakeIngestDeps,
  fakeLedgerDeps,
  fakeNotificationDeps,
  fakePlansDeps,
  fakeReconcileDeps,
  fakeRepo,
  fakeUsers,
  NOW,
  sampleView,
  TX_ID,
  USER_HEADER,
} from "./helpers/fake-ledger";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}`, ...USER_HEADER };

function setup(repo = fakeRepo()) {
  const logs: string[] = [];
  const logger = createLogger("test", {
    level: "info",
    destination: new Writable({
      write: (chunk, _e, cb) => {
        logs.push(String(chunk));
        cb();
      },
    }),
  });
  const app = buildApp({
    logger,
    internalToken: TOKEN,
    users: fakeUsers(),
    statusRepo: { getStatus: async () => ({ schemaVersion: "2", dbTime: NOW }) },
    ledger: fakeLedgerDeps(repo),
    exports: fakeExportDeps(),
    reconcile: fakeReconcileDeps(),
    notifications: fakeNotificationDeps(),
    ingest: fakeIngestDeps(),
    plans: fakePlansDeps(),
  });
  return { app, repo, logs };
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";
const call = (
  app: ReturnType<typeof setup>["app"],
  method: Method,
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
) =>
  app.inject({
    method,
    url,
    headers: { ...AUTH, ...headers },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

describe("every ledger route needs the token", () => {
  it.each([
    ["POST", "/v1/quick-log"],
    ["POST", "/v1/transactions"],
    ["GET", "/v1/transactions"],
    ["GET", `/v1/transactions/${TX_ID}`],
    ["PATCH", `/v1/transactions/${TX_ID}`],
    ["DELETE", `/v1/transactions/${TX_ID}`],
    ["POST", `/v1/transactions/${TX_ID}/restore`],
    ["GET", "/v1/summary?period=today"],
    ["GET", "/v1/categories"],
  ] as const)("%s %s → 401", async (method, url) => {
    const { app, repo } = setup();
    const res = await app.inject({ method, url });
    expect(res.statusCode).toBe(401);
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.list).not.toHaveBeenCalled();
  });
});

describe("POST /v1/quick-log", () => {
  it("parses, maps the keyword to a category id and saves (201)", async () => {
    const { app, repo } = setup();
    const res = await call(
      app,
      "POST",
      "/v1/quick-log",
      { text: "250 chai", clientRef: "tg:1:42" },
      {
        "x-cashlit-actor": "bot",
      },
    );
    expect(res.statusCode).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(
      {
        amountPaise: 25_000,
        direction: "debit",
        occurredAt: NOW,
        paymentMethod: "upi",
        categoryId: 1,
        parts: [],
        payeeName: null,
        note: "chai",
        source: "manual",
        clientRef: "tg:1:42",
      },
      "bot",
    );
    expect(res.json()).toMatchObject({
      created: true,
      needsCategory: false,
      transaction: { id: TX_ID, amount: "₹250", category: { slug: "eating_out" }, deleted: false },
    });
  });

  it("saves a payment over several categories as one entry with parts", async () => {
    const { app, repo } = setup();
    await call(app, "POST", "/v1/quick-log", { text: "500 blinkit 300 food 200 eyeliner" });
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amountPaise: 50_000,
        categoryId: null,
        note: "blinkit",
        parts: [
          { amountPaise: 30_000, categoryId: 1, label: "food" },
          { amountPaise: 20_000, categoryId: null, label: "eyeliner" },
        ],
      }),
      "api",
    );
  });

  it("says what the parts add up to, but logs only the reason", async () => {
    const { app, repo, logs } = setup();
    const res = await call(app, "POST", "/v1/quick-log", {
      text: "500 blinkit 300 food 180 makeup",
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      error: "unparseable",
      reason: "parts_mismatch",
      sums: { parts: "₹480", total: "₹500" },
    });
    expect(repo.create).not.toHaveBeenCalled();
    expect(logs.join("")).not.toMatch(/480|makeup/);
  });

  it("returns 200 with the same entry when the clientRef was already used", async () => {
    const repo = fakeRepo();
    repo.create.mockResolvedValueOnce({ created: false, transaction: sampleView() });
    const { app } = setup(repo);
    const res = await call(app, "POST", "/v1/quick-log", {
      text: "250 chai",
      clientRef: "tg:1:42",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ created: false, transaction: { id: TX_ID } });
  });

  it("flags needsCategory when no keyword matched", async () => {
    const repo = fakeRepo();
    repo.create.mockResolvedValueOnce({
      created: true,
      transaction: sampleView({ category: null }),
    });
    const { app } = setup(repo);
    const res = await call(app, "POST", "/v1/quick-log", { text: "got 5000 from papa" });
    expect(res.json().needsCategory).toBe(true);
    expect(repo.create.mock.calls[0]?.[0]).toMatchObject({
      direction: "credit",
      payeeName: "papa",
      categoryId: null,
    });
  });

  it.each([
    ["hello", "no_amount"],
    ["2 samosa 40", "multiple_amounts"],
    ["0 chai", "amount_out_of_range"],
    [`250 ${"x".repeat(300)}`, "too_long"],
  ])("422 for %j (%s) and saves nothing", async (text, reason) => {
    const { app, repo } = setup();
    const res = await call(app, "POST", "/v1/quick-log", { text });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ error: "unparseable", reason });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it.each([
    ["missing text", {}, "text"],
    ["bad clientRef", { text: "250 chai", clientRef: "has spaces" }, "clientRef"],
    ["unknown key", { text: "250 chai", extra: 1 }, "body"],
  ])("400 for %s", async (_label, body, field) => {
    const { app } = setup();
    const res = await call(app, "POST", "/v1/quick-log", body);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "invalid", field });
  });

  it("rejects an unknown actor", async () => {
    const { app, repo } = setup();
    const res = await call(
      app,
      "POST",
      "/v1/quick-log",
      { text: "250 chai" },
      { "x-cashlit-actor": "system" },
    );
    expect(res.json()).toEqual({ error: "invalid", field: "x-cashlit-actor" });
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe("POST /v1/transactions", () => {
  const valid = { amountPaise: 25_000, direction: "debit" };

  it("creates with defaults (now, default method, actor api)", async () => {
    const { app, repo } = setup();
    const res = await call(app, "POST", "/v1/transactions", valid);
    expect(res.statusCode).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ occurredAt: NOW, paymentMethod: "upi", source: "manual" }),
      "api",
    );
  });

  it("accepts an IST offset date and stores the instant", async () => {
    const { app, repo } = setup();
    await call(app, "POST", "/v1/transactions", {
      ...valid,
      occurredAt: "2026-12-13T10:00:00+05:30",
    });
    expect(repo.create.mock.calls[0]?.[0]).toMatchObject({
      occurredAt: new Date("2026-12-13T04:30:00Z"),
    });
  });

  it.each([
    ["zero amount", { amountPaise: 0 }, "amountPaise"],
    ["fractional paise", { amountPaise: 12.5 }, "amountPaise"],
    ["amount as string", { amountPaise: "250" }, "amountPaise"],
    ["over the limit", { amountPaise: 100_000_001 }, "amountPaise"],
    ["unknown method", { paymentMethod: "crypto" }, "paymentMethod"],
    ["bad direction", { direction: "sideways" }, "direction"],
    ["note too long", { note: "SECRETNOTE".repeat(21) }, "note"],
    ["payee too long", { payeeName: "x".repeat(61) }, "payeeName"],
    ["not a date", { occurredAt: "yesterday" }, "occurredAt"],
    ["date without offset", { occurredAt: "2026-12-13T10:00:00" }, "occurredAt"],
    ["category id 0", { categoryId: 0 }, "categoryId"],
    ["unknown key", { amount: 250 }, "body"],
  ])("400 for %s, naming the field but never echoing the value", async (_label, over, field) => {
    const { app, repo } = setup();
    const res = await call(app, "POST", "/v1/transactions", { ...valid, ...over });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "invalid", field });
    expect(res.body).not.toContain("SECRETNOTE");
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe("transaction by id", () => {
  it("GET returns the entry, 404 when missing, 400 for a bad id", async () => {
    const repo = fakeRepo();
    const { app } = setup(repo);
    expect((await call(app, "GET", `/v1/transactions/${TX_ID}`)).json().transaction.id).toBe(TX_ID);
    repo.get.mockResolvedValueOnce(null);
    expect((await call(app, "GET", `/v1/transactions/${TX_ID}`)).statusCode).toBe(404);
    const bad = await call(app, "GET", "/v1/transactions/not-a-uuid");
    expect([bad.statusCode, bad.json()]).toEqual([400, { error: "invalid", field: "id" }]);
  });

  it("PATCH passes the change and the actor to the repo", async () => {
    const { app, repo } = setup();
    const res = await call(
      app,
      "PATCH",
      `/v1/transactions/${TX_ID}`,
      { amountPaise: 30_000, categoryId: null },
      {
        "x-cashlit-actor": "bot",
      },
    );
    expect(res.statusCode).toBe(200);
    expect(repo.update).toHaveBeenCalledWith(
      TX_ID,
      { amountPaise: 30_000, categoryId: null },
      "bot",
    );
  });

  it("PATCH amountText is parsed by the API (₹1,250.50 → 125050 paise)", async () => {
    const { app, repo } = setup();
    await call(app, "PATCH", `/v1/transactions/${TX_ID}`, { amountText: "1,250.50" });
    expect(repo.update).toHaveBeenCalledWith(TX_ID, { amountPaise: 125_050 }, "api");
  });

  it("PATCH dateText moves the entry to that IST date, keeping its time", async () => {
    const { app, repo } = setup(); // the fake entry is at 13 Dec, 14:00 IST
    await call(app, "PATCH", `/v1/transactions/${TX_ID}`, { dateText: "10/12" });
    expect(repo.update).toHaveBeenCalledWith(
      TX_ID,
      { occurredAt: new Date("2026-12-10T08:30:00Z") },
      "api",
    );
  });

  it.each([
    ["amountText", { amountText: "abc" }],
    ["dateText", { dateText: "31/02" }],
    ["amountText", { amountText: "300", amountPaise: 30_000 }],
  ])("PATCH rejects a bad %s", async (field, body) => {
    const { app, repo } = setup();
    const res = await call(app, "PATCH", `/v1/transactions/${TX_ID}`, body);
    expect([res.statusCode, res.json()]).toEqual([400, { error: "invalid", field }]);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it("PATCH with nothing to change is a 400", async () => {
    const { app } = setup();
    expect((await call(app, "PATCH", `/v1/transactions/${TX_ID}`, {})).statusCode).toBe(400);
  });

  it("PATCH can't set what only reconciliation may set", async () => {
    const { app } = setup();
    for (const body of [{ refNo: "1" }, { bankPayee: { name: "X", upiId: null } }]) {
      const res = await call(app, "PATCH", `/v1/transactions/${TX_ID}`, body);
      expect(res.statusCode).toBe(400);
    }
  });

  it("PATCH on an undone entry is a 409; on a missing one a 404", async () => {
    const repo = fakeRepo();
    const { app } = setup(repo);
    repo.update.mockRejectedValueOnce(new LedgerError("deleted"));
    const deleted = await call(app, "PATCH", `/v1/transactions/${TX_ID}`, { amountPaise: 100 });
    expect([deleted.statusCode, deleted.json()]).toEqual([409, { error: "deleted" }]);
    repo.update.mockRejectedValueOnce(new LedgerError("reconciled"));
    const locked = await call(app, "PATCH", `/v1/transactions/${TX_ID}`, { amountPaise: 100 });
    expect([locked.statusCode, locked.json()]).toEqual([409, { error: "reconciled" }]);
    repo.update.mockRejectedValueOnce(new LedgerError("not_found"));
    expect(
      (await call(app, "PATCH", `/v1/transactions/${TX_ID}`, { amountPaise: 100 })).statusCode,
    ).toBe(404);
  });

  it("a repo validation error becomes a 400 naming the field", async () => {
    const repo = fakeRepo();
    repo.update.mockRejectedValueOnce(new LedgerError("invalid", "categoryKind"));
    const { app } = setup(repo);
    const res = await call(app, "PATCH", `/v1/transactions/${TX_ID}`, { categoryId: 40 });
    expect([res.statusCode, res.json()]).toEqual([
      400,
      { error: "invalid", field: "categoryKind" },
    ]);
  });

  it("DELETE undoes and restore brings back", async () => {
    const { app, repo } = setup();
    const del = await call(app, "DELETE", `/v1/transactions/${TX_ID}`);
    expect(del.json()).toMatchObject({ changed: true, transaction: { deleted: true } });
    const restored = await call(app, "POST", `/v1/transactions/${TX_ID}/restore`);
    expect(restored.json()).toMatchObject({ changed: true, transaction: { deleted: false } });
    expect(repo.softDelete).toHaveBeenCalledWith(TX_ID, "api");
  });
});

describe("GET /v1/transactions", () => {
  it("passes filters through and caps the page size", async () => {
    const { app, repo } = setup();
    const res = await call(app, "GET", "/v1/transactions?limit=10&from=2026-12-01T00:00:00Z");
    expect(res.statusCode).toBe(200);
    expect(repo.list).toHaveBeenCalledWith({ limit: 10, from: new Date("2026-12-01T00:00:00Z") });
    expect((await call(app, "GET", "/v1/transactions?limit=1000")).statusCode).toBe(400);
    expect((await call(app, "GET", "/v1/transactions?sort=amount")).statusCode).toBe(400);
  });
});

describe("GET /v1/summary", () => {
  it("computes IST bounds for the period and formats totals", async () => {
    const repo = fakeRepo();
    repo.summary.mockImplementationOnce(async (bounds) => ({
      bounds,
      debit: {
        totalPaise: 36_500,
        count: 2,
        byCategory: [
          {
            category: { id: 1, slug: "eating_out", name: "Eating out / Ordered", emoji: "🍕" },
            totalPaise: 36_500,
            count: 2,
          },
        ],
      },
      credit: { totalPaise: 0, count: 0, byCategory: [] },
      moved: { totalPaise: 200_000, count: 1 },
      count: 3,
    }));
    const { app } = setup(repo);
    const res = await call(app, "GET", "/v1/summary?period=week");
    expect(res.json()).toMatchObject({
      period: "week",
      firstDay: "2026-12-07",
      lastDay: "2026-12-13",
      startUtc: "2026-12-06T18:30:00.000Z",
      debit: {
        total: "₹365",
        count: 2,
        byCategory: [{ total: "₹365", category: { slug: "eating_out" } }],
      },
      credit: { total: "₹0" },
      moved: { totalPaise: 200_000, total: "₹2,000", count: 1 },
      count: 3,
    });
  });

  it("400 for an unknown period", async () => {
    const { app } = setup();
    const res = await call(app, "GET", "/v1/summary?period=year");
    expect([res.statusCode, res.json()]).toEqual([400, { error: "invalid", field: "period" }]);
  });
});

describe("GET /v1/categories", () => {
  it("lists all, or one kind", async () => {
    const { app } = setup();
    expect((await call(app, "GET", "/v1/categories")).json().categories).toHaveLength(6);
    const income = (await call(app, "GET", "/v1/categories?kind=income")).json().categories;
    expect(income.map((c: { slug: string }) => c.slug)).toEqual(["income", "salary"]);
    expect((await call(app, "GET", "/v1/categories?kind=other")).statusCode).toBe(400);
  });

  it("lists what fits a direction: transfers fit both", async () => {
    const { app } = setup();
    const slugs = async (direction: string) =>
      (await call(app, "GET", `/v1/categories?direction=${direction}`))
        .json()
        .categories.map((c: { slug: string }) => c.slug);
    expect(await slugs("debit")).toEqual(["eating_out", "bills", "electricity", "transfers"]);
    expect(await slugs("credit")).toEqual(["income", "salary", "transfers"]);
    expect((await call(app, "GET", "/v1/categories?direction=up")).statusCode).toBe(400);
  });
});

describe("error handling never leaks input or internals", () => {
  it("malformed JSON → 400 bad_request without quoting the body", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/v1/quick-log",
      headers: { ...AUTH, "content-type": "application/json" },
      payload: '{"text": "SECRETNOTE',
    });
    expect([res.statusCode, res.json()]).toEqual([400, { error: "bad_request" }]);
    expect(res.body).not.toContain("SECRETNOTE");
  });

  it("an unexpected error → 500 internal; the log has no message or query params", async () => {
    const repo = fakeRepo();
    repo.create.mockRejectedValueOnce(
      Object.assign(new Error("Failed query: insert ... params: SECRETNOTE,25000"), {
        cause: { code: "23505", constraint_name: "transactions_client_ref_unique" },
      }),
    );
    const { app, logs } = setup(repo);
    const res = await call(app, "POST", "/v1/quick-log", { text: "250 SECRETNOTE" });
    expect([res.statusCode, res.json()]).toEqual([500, { error: "internal" }]);
    const errorLog = logs.find((l) => l.includes("unhandled_error")) ?? "";
    expect(errorLog).toContain("23505");
    expect(errorLog).toContain("transactions_client_ref_unique");
    expect(logs.join("")).not.toContain("SECRETNOTE");
  });

  it("unknown routes are 401 without the token and 404 with it", async () => {
    const { app } = setup();
    expect((await app.inject({ method: "GET", url: "/v1/nope" })).statusCode).toBe(401);
    const res = await call(app, "GET", "/v1/nope");
    expect([res.statusCode, res.json()]).toEqual([404, { error: "not_found" }]);
  });

  it("request bodies are never logged", async () => {
    const { app, logs } = setup();
    await call(app, "POST", "/v1/quick-log", { text: "250 SECRETNOTE chai" });
    expect(logs.join("")).not.toContain("SECRETNOTE");
  });
});

describe("PATCH splitText and partCategory", () => {
  const patch = (body: unknown, repo = fakeRepo()) => {
    const { app } = setup(repo);
    return { repo, res: call(app, "PATCH", `/v1/transactions/${TX_ID}`, body) };
  };

  it("reads the parts against the entry's own amount", async () => {
    const { repo, res } = patch({ splitText: "200 food rest eyeliner" }); // the sample is ₹250
    expect((await res).statusCode).toBe(200);
    expect(repo.update).toHaveBeenCalledWith(
      TX_ID,
      {
        parts: [
          { amountPaise: 20_000, categoryId: 1, label: "food" },
          { amountPaise: 5_000, categoryId: null, label: "eyeliner" },
        ],
      },
      "api",
    );
  });

  it("null removes the split; a part gets its category", async () => {
    const removed = patch({ splitText: null });
    await removed.res;
    expect(removed.repo.update).toHaveBeenCalledWith(TX_ID, { parts: null }, "api");
    const partCategory = { position: 2, categoryId: 1 };
    const filed = patch({ partCategory });
    await filed.res;
    expect(filed.repo.update).toHaveBeenCalledWith(TX_ID, { partCategory }, "api");
  });

  it("refuses parts that don't add up, and reports 409 for a split entry", async () => {
    const wrong = patch({ splitText: "200 food 10 milk" });
    expect((await wrong.res).json()).toMatchObject({ reason: "parts_mismatch" });
    expect(wrong.repo.update).not.toHaveBeenCalled();

    const repo = fakeRepo();
    repo.update.mockRejectedValueOnce(new LedgerError("split"));
    const res = await patch({ amountPaise: 100 }, repo).res;
    expect([res.statusCode, res.json()]).toEqual([409, { error: "split" }]);
  });
});
