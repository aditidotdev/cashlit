import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { buildCsv, CSV_COLUMNS, csvCell, exportFilename, istDateTime } from "../src/ledger/export";
import { createGmailMailer, createMailer, type MailTransport } from "../src/mailer";
import { maskEmail } from "../src/settings";
import {
  CATEGORIES,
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

describe("csvCell", () => {
  it.each([
    ["plain", "plain"],
    ["a,b", '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ["two\nlines", '"two\nlines"'],
    ["=1+1", "'=1+1"],
    ["+91 call", "'+91 call"],
    ["-5 off", "'-5 off"],
    ["@SUM(A1)", "'@SUM(A1)"],
    ["\tTAB", "'\tTAB"],
    ['=HYPERLINK("x","y")', `"'=HYPERLINK(""x"",""y"")"`],
    ["चाय ☕", "चाय ☕"],
  ])("%j → %j", (input, out) => {
    expect(csvCell(input)).toBe(out);
  });

  it("null is empty; numbers are not formula-guarded", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell(-5)).toBe("-5");
  });
});

describe("buildCsv", () => {
  it("has a BOM, the header, IST times, rupees, parent category and CRLF", () => {
    const csv = buildCsv(
      [
        sampleView({ category: CATEGORIES[3], note: "masala, chai", payeeName: "Ramesh" }),
        sampleView({
          id: "11111111-1111-4111-8111-111111111111",
          amountPaise: 500_005,
          direction: "credit",
          category: null,
          note: null,
          occurredAt: new Date("2026-12-12T18:29:00Z"), // 23:59 IST
        }),
      ],
      CATEGORIES,
    );
    expect(csv.startsWith("﻿")).toBe(true);
    const lines = csv.slice(1).split("\r\n");
    expect(lines[0]).toBe(CSV_COLUMNS.join(","));
    expect(lines[1]).toBe(
      `2026-12-13 14:00,250.00,debit,Electricity,Bills,upi,SBI savings,Ramesh,"masala, chai",confirmed,manual,,${TX_ID},`,
    );
    expect(lines[2]).toBe(
      "2026-12-12 23:59,5000.05,credit,,,upi,SBI savings,,,confirmed,manual,,11111111-1111-4111-8111-111111111111,",
    );
    expect(lines[3]).toBe("");
  });

  it("an empty ledger is just the header", () => {
    expect(buildCsv([], CATEGORIES)).toBe(`﻿${CSV_COLUMNS.join(",")}\r\n`);
  });

  it("file name and times use the IST date", () => {
    expect(istDateTime(new Date("2026-12-12T18:31:00Z"))).toBe("2026-12-13 00:01");
    expect(exportFilename(new Date("2026-12-12T18:31:00Z"))).toBe("cashlit-export-2026-12-13.csv");
  });
});

describe("maskEmail", () => {
  it.each([
    ["rohit.k@gmail.com", "r***@gmail.com"],
    ["a@b.in", "a***@b.in"],
    ["nobody", "***"],
    ["@x.com", "***"],
  ])("%s → %s", (input, out) => {
    expect(maskEmail(input)).toBe(out);
  });
});

describe("mailer", () => {
  it("sends the CSV as an attachment; subject and body carry no amounts", async () => {
    const sent: Parameters<MailTransport["sendMail"]>[0][] = [];
    const mailer = createMailer(
      {
        sendMail: async (m) => {
          sent.push(m);
        },
      },
      "me@gmail.com",
    );
    await mailer.sendExport({
      to: "me@gmail.com",
      filename: "cashlit-export-2026-12-13.csv",
      csv: "﻿date_ist,amount_inr\r\n2026-12-13 14:00,250.00\r\n",
      rows: 1,
      dateLabel: "13 Dec 2026",
    });
    const m = sent[0];
    expect(m?.subject).toBe("Cashlit export · 13 Dec 2026");
    expect(m?.from).toBe("Cashlit <me@gmail.com>");
    expect(m?.text).toContain("(1 entry)");
    expect(`${m?.subject}${m?.text}`).not.toMatch(/250|₹/);
    expect(m?.attachments).toEqual([
      {
        filename: "cashlit-export-2026-12-13.csv",
        content: expect.stringContaining("250.00"),
        contentType: "text/csv; charset=utf-8",
      },
    ]);
  });

  it("is off (null) without SMTP credentials", () => {
    expect(createGmailMailer(undefined, undefined)).toBeNull();
    expect(createGmailMailer("me@gmail.com", undefined)).toBeNull();
    expect(createGmailMailer("me@gmail.com", "abcdabcdabcdabcd")).not.toBeNull();
  });
});

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}`, "x-cashlit-actor": "bot", ...USER_HEADER };

function setup(opts: { email?: string | null; mailer?: boolean } = {}) {
  const logs: string[] = [];
  const repo = fakeRepo();
  const exportsDeps = fakeExportDeps(opts.email === undefined ? "rohit.k@gmail.com" : opts.email);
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
    statusRepo: { getStatus: async () => ({ schemaVersion: "2", dbTime: NOW }) },
    ledger: fakeLedgerDeps(repo),
    exports: {
      settings: exportsDeps.settings,
      mailer: opts.mailer === false ? null : exportsDeps.mailer,
    },
    reconcile: fakeReconcileDeps(),
    notifications: fakeNotificationDeps(),
    ingest: fakeIngestDeps(),
    plans: fakePlansDeps(),
  });
  return { app, repo, ...exportsDeps, logs };
}

describe("export and delete-all routes", () => {
  it.each([
    ["GET", "/v1/settings/export-email"],
    ["PUT", "/v1/settings/export-email"],
    ["POST", "/v1/export"],
    ["GET", "/v1/transactions/count"],
    ["POST", "/v1/delete-all"],
    ["POST", "/v1/restore-all"],
  ] as const)("%s %s needs the token", async (method, url) => {
    const { app, repo, mailer } = setup();
    expect((await app.inject({ method, url })).statusCode).toBe(401);
    expect(repo.softDeleteAll).not.toHaveBeenCalled();
    expect(mailer.sendExport).not.toHaveBeenCalled();
  });

  it("GET export-email is masked, or null when unset", async () => {
    const set = setup();
    const res = await set.app.inject({
      method: "GET",
      url: "/v1/settings/export-email",
      headers: AUTH,
    });
    expect(res.json()).toEqual({ email: "r***@gmail.com" });
    const unset = setup({ email: null });
    const none = await unset.app.inject({
      method: "GET",
      url: "/v1/settings/export-email",
      headers: AUTH,
    });
    expect(none.json()).toEqual({ email: null });
  });

  it("PUT export-email validates, saves with the actor and never echoes the input", async () => {
    const { app, settings } = setup();
    const bad = await app.inject({
      method: "PUT",
      url: "/v1/settings/export-email",
      headers: AUTH,
      payload: { email: "not-an-email" },
    });
    expect([bad.statusCode, bad.json()]).toEqual([400, { error: "invalid", field: "email" }]);
    expect(bad.body).not.toContain("not-an-email");

    const ok = await app.inject({
      method: "PUT",
      url: "/v1/settings/export-email",
      headers: AUTH,
      payload: { email: "papa@example.com" },
    });
    expect(ok.json()).toEqual({ email: "p***@example.com" });
    expect(settings.setExportEmail).toHaveBeenCalledWith("papa@example.com", "bot");
  });

  it("POST /v1/export emails the CSV and returns the masked address", async () => {
    const { app, mailer, logs } = setup();
    const res = await app.inject({ method: "POST", url: "/v1/export", headers: AUTH });
    expect(res.json()).toEqual({ rows: 1, to: "r***@gmail.com" });
    expect(mailer.sendExport).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "rohit.k@gmail.com",
        filename: "cashlit-export-2026-12-13.csv",
        rows: 1,
        dateLabel: "13 Dec 2026",
      }),
    );
    expect(logs.join("")).not.toContain("rohit");
  });

  it("409 without an address, 503 without SMTP, 502 when sending fails", async () => {
    const noEmail = setup({ email: null });
    const r1 = await noEmail.app.inject({ method: "POST", url: "/v1/export", headers: AUTH });
    expect([r1.statusCode, r1.json()]).toEqual([409, { error: "no_export_email" }]);

    const noSmtp = setup({ mailer: false });
    const r2 = await noSmtp.app.inject({ method: "POST", url: "/v1/export", headers: AUTH });
    expect([r2.statusCode, r2.json()]).toEqual([503, { error: "email_not_configured" }]);

    const failing = setup();
    failing.mailer.sendExport.mockRejectedValueOnce(
      new Error("Invalid login for rohit.k@gmail.com"),
    );
    const r3 = await failing.app.inject({ method: "POST", url: "/v1/export", headers: AUTH });
    expect([r3.statusCode, r3.json()]).toEqual([502, { error: "email_failed" }]);
    expect(failing.logs.join("")).toContain("export_email_failed");
    expect(failing.logs.join("")).not.toContain("rohit");
  });

  it("GET /v1/transactions/count", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: "/v1/transactions/count", headers: AUTH });
    expect(res.json()).toEqual({ count: 1 });
  });

  it("delete-all needs the exact confirm phrase", async () => {
    const { app, repo } = setup();
    for (const payload of [{}, { confirm: "delete all" }, { confirm: "DELETE ALL", x: 1 }]) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/delete-all",
        headers: AUTH,
        payload,
      });
      expect(res.statusCode).toBe(400);
    }
    expect(repo.softDeleteAll).not.toHaveBeenCalled();

    repo.softDeleteAll.mockResolvedValueOnce({ batchId: TX_ID, count: 7 });
    const ok = await app.inject({
      method: "POST",
      url: "/v1/delete-all",
      headers: AUTH,
      payload: { confirm: "DELETE ALL" },
    });
    expect(ok.json()).toEqual({ batchId: TX_ID, count: 7 });
    expect(repo.softDeleteAll).toHaveBeenCalledWith("bot");
  });

  it("restore-all takes a batch UUID", async () => {
    const { app, repo } = setup();
    const bad = await app.inject({
      method: "POST",
      url: "/v1/restore-all",
      headers: AUTH,
      payload: { batchId: "nope" },
    });
    expect([bad.statusCode, bad.json()]).toEqual([400, { error: "invalid", field: "batchId" }]);

    repo.restoreAll.mockResolvedValueOnce({ count: 7 });
    const ok = await app.inject({
      method: "POST",
      url: "/v1/restore-all",
      headers: AUTH,
      payload: { batchId: TX_ID },
    });
    expect(ok.json()).toEqual({ count: 7 });
    expect(repo.restoreAll).toHaveBeenCalledWith(TX_ID, "bot");
  });
});
