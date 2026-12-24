import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { LedgerError } from "../src/ledger/repo";
import { StatementRejected } from "../src/reconcile";
import { previewText, rejectionText } from "../src/reconcile/preview";
import { bankAccount } from "./helpers/bank-file";
import {
  emptyReport,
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
const AUTH = { authorization: `Bearer ${TOKEN}`, "x-cashlit-actor": "script", ...USER_HEADER };
const REVIEW_ID = "0190a0a0-0000-7000-8000-0000000000aa";

function setup() {
  const logs: string[] = [];
  const reconcile = fakeReconcileDeps();
  const app = buildApp({
    logger: createLogger("test", {
      level: "info",
      destination: new Writable({
        write: (chunk, _e, cb) => {
          logs.push(String(chunk));
          cb();
        },
      }),
    }),
    internalToken: TOKEN,
    users: fakeUsers(),
    statusRepo: { getStatus: async () => ({ schemaVersion: "3", dbTime: NOW }) },
    ledger: fakeLedgerDeps(fakeRepo()),
    exports: fakeExportDeps(),
    reconcile,
    notifications: fakeNotificationDeps(),
    ingest: fakeIngestDeps(),
    plans: fakePlansDeps(),
  });
  return { app, logs, ...reconcile };
}

const statement = () =>
  bankAccount([
    ["2026-12-02", -250, { payee: "SECRETPAYEE", upiId: "secretupi", note: "secretnote" }],
    ["2026-12-03", 500],
  ]).file("2026-12-01", "2026-12-10");

const post = (app: ReturnType<typeof setup>["app"], url: string, payload: unknown) =>
  app.inject({ method: "POST", url, headers: AUTH, payload: payload as object });

describe("every reconcile route needs the token", () => {
  it.each([
    ["POST", "/v1/statements/import"],
    ["GET", "/v1/reconciliation"],
    ["GET", "/v1/review/next"],
    ["POST", `/v1/review/${REVIEW_ID}/resolve`],
    ["GET", "/v1/sources"],
  ] as const)("%s %s → 401", async (method, url) => {
    const { app, reconciler, queries } = setup();
    expect((await app.inject({ method, url })).statusCode).toBe(401);
    for (const fn of [...Object.values(reconciler), ...Object.values(queries)]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});

describe("POST /v1/statements/import", () => {
  it.each([true, false])("passes the statement on, dryRun=%s", async (dryRun) => {
    const { app, reconciler } = setup();
    const res = await post(app, "/v1/statements/import", { dryRun, statement: statement() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ dryRun, ...emptyReport });
    expect(reconciler.importStatement).toHaveBeenCalledWith(statement(), "script", {
      dryRun,
      now: NOW,
    });
  });

  it("names the reason and row of a refused file", async () => {
    const { app, reconciler } = setup();
    reconciler.importStatement.mockRejectedValue(
      new StatementRejected("overlap_differs", 9, "2026-12-03"),
    );
    const res = await post(app, "/v1/statements/import", {
      dryRun: false,
      statement: statement(),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      error: "statement_rejected",
      reason: "overlap_differs",
      row: 9,
      day: "2026-12-03",
    });
  });

  const bad: [string, (s: ReturnType<typeof statement>) => unknown][] = [
    ["no dryRun flag", (s) => ({ statement: s })],
    [
      "a full account number",
      (s) => ({ dryRun: true, statement: { ...s, accountLast4: "00012345" } }),
    ],
    [
      "a date that doesn't exist",
      (s) => ({ dryRun: true, statement: { ...s, periodEnd: "2026-02-31" } }),
    ],
    ["rupees with decimals", (s) => ({ dryRun: true, statement: { ...s, closingPaise: 10.5 } })],
    ["unknown fields", (s) => ({ dryRun: true, statement: { ...s, rawText: "SECRETPAYEE" } })],
    ...(
      [
        ["a zero amount", { amountPaise: 0 }],
        ["an unknown method", { method: "SECRETPAYEE" }],
        ["an unknown kind", { kind: "SECRETPAYEE" }],
        ["a reference with symbols", { refNo: "SECRETPAYEE/1" }],
        ["a very long payee", { payee: "SECRETPAYEE".repeat(50) }],
      ] as const
    ).map(([name, over]): [string, (s: ReturnType<typeof statement>) => unknown] => [
      name,
      (s) => ({ dryRun: true, statement: { ...s, lines: [{ ...s.lines[0], ...over }] } }),
    ]),
  ];
  it.each(bad)("refuses %s without repeating it", async (_name, make) => {
    const { app, reconciler, logs } = setup();
    const res = await post(app, "/v1/statements/import", make(statement()));
    expect(res.statusCode).toBe(400);
    expect(reconciler.importStatement).not.toHaveBeenCalled();
    expect(res.body + logs.join("")).not.toMatch(/secret/i);
  });

  it("takes a year of lines, but not an endless body", async () => {
    const { app } = setup();
    const line = statement().lines[0];
    const of = (n: number) => ({
      dryRun: true,
      statement: { ...statement(), lines: Array.from({ length: n }, () => line) },
    });
    expect((await post(app, "/v1/statements/import", of(2000))).statusCode).toBe(200);
    expect((await post(app, "/v1/statements/import", of(6000))).statusCode).toBe(413);
  });

  it("logs counts only, also when it fails", async () => {
    const { app, reconciler, logs } = setup();
    const body = { dryRun: false, statement: statement() };
    await post(app, "/v1/statements/import", body);
    reconciler.importStatement.mockRejectedValue(new StatementRejected("balance_chain", 7));
    await post(app, "/v1/statements/import", body);
    reconciler.importStatement.mockRejectedValue(new Error("insert SECRETPAYEE failed"));
    const res = await post(app, "/v1/statements/import", body);
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toMatch(/secret/i);
    expect(logs.join("")).toContain("statement_import");
    expect(logs.join("")).not.toMatch(/secretupi|secretnote|600000000000/);
  });
});

describe("after an entry changes", () => {
  it.each([
    ["POST", "/v1/quick-log", { text: "250 chai" }],
    ["PATCH", `/v1/transactions/${TX_ID}`, { note: "x" }],
    ["POST", `/v1/transactions/${TX_ID}/restore`, undefined],
  ] as const)("%s %s looks for its bank line", async (method, url, payload) => {
    const { app, reconciler } = setup();
    await app.inject({ method, url, headers: AUTH, payload });
    expect(reconciler.settle).toHaveBeenCalledTimes(1);
  });

  it("a failure there doesn't fail the saved change, or leak into the log", async () => {
    const { app, reconciler, logs } = setup();
    reconciler.settle.mockRejectedValue(new Error("update SECRETPAYEE failed"));
    const res = await post(app, "/v1/quick-log", { text: "250 chai" });
    expect(res.statusCode).toBe(201);
    expect(logs.join("")).toContain("after_change_failed");
    expect(logs.join("")).not.toContain("SECRETPAYEE");
  });
});

describe("review", () => {
  it("returns a card with the bank's date and amount", async () => {
    const { app, queries } = setup();
    queries.nextReview.mockResolvedValue({
      remaining: 3,
      card: {
        type: "confirm_match",
        id: REVIEW_ID,
        line: { date: "2026-12-03", direction: "debit", amountPaise: 25_000 },
        transaction: sampleView(),
      },
    });
    const res = await app.inject({
      method: "GET",
      url: `/v1/review/next?after=${TX_ID}`,
      headers: AUTH,
    });
    expect(queries.nextReview).toHaveBeenCalledWith(TX_ID);
    expect(res.json()).toMatchObject({
      remaining: 3,
      card: {
        type: "confirm_match",
        id: REVIEW_ID,
        line: { date: "2026-12-03", amount: "₹250" },
        transaction: { id: TX_ID },
      },
    });
  });

  it("refuses a bad cursor", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: "/v1/review/next?after=1", headers: AUTH });
    expect(res.statusCode).toBe(400);
  });

  it("passes the answer on, and refuses unknown ones", async () => {
    const { app, reconciler } = setup();
    const url = `/v1/review/${REVIEW_ID}/resolve`;
    expect((await post(app, url, { answer: "same" })).json()).toMatchObject({
      changed: true,
      transaction: { id: TX_ID },
    });
    expect(reconciler.resolve).toHaveBeenCalledWith(REVIEW_ID, "same", "script");
    expect((await post(app, url, { answer: "maybe" })).statusCode).toBe(400);
    reconciler.resolve.mockRejectedValue(new LedgerError("not_found"));
    expect((await post(app, url, { answer: "keep" })).statusCode).toBe(404);
  });
});

describe("the terminal preview", () => {
  const s = statement();
  const report = {
    ...emptyReport,
    counts: { known: 4, matched: 1, added: 9, held: 1, history: 8, missing: 1 },
    gaps: [{ from: "2026-11-10", to: "2026-11-20" }],
    lines: [
      { row: 7, outcome: "held" as const, history: false, daysApart: 3 },
      { row: 8, outcome: "added" as const, history: true, daysApart: null },
    ],
  };

  it("shows counts, gaps and only the lines that aren't history", () => {
    const text = previewText(report, s.lines);
    expect(text).toContain("SECRETPAYEE · secretnote");
    expect(text).toContain("will ask: same payment? (3 days apart)");
    expect(text).toContain("2026-11-10 to 2026-11-20");
    expect(text).toMatch(/ 8 {2}older than your first entry/);
    expect(text).toMatch(/ 1 {2}new, to be added/);
    expect(text).not.toContain("2026-12-03 ");
  });

  it("can't be made to send escape codes to the terminal", () => {
    const [line] = s.lines;
    if (!line) throw new Error("no line");
    const text = previewText(report, [{ ...line, payee: "\u001b[2J\u202eEVIL\r" }]);
    for (const c of ["\u001b", "\u202e", "\r"]) expect(text).not.toContain(c);
    expect(text).toContain("EVIL");
  });

  it("explains a refusal in words", () => {
    expect(rejectionText("balance_chain", 12, null)).toContain("row 12");
    expect(rejectionText("overlap_differs", null, "2026-12-03")).toContain("2026-12-03");
    expect(rejectionText("no_table", null, null)).toContain("no_table");
  });
});
