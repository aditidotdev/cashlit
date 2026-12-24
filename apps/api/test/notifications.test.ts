import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { ingestionSchema } from "../src/config/ingestion";
import { LedgerError } from "../src/ledger/repo";
import { isQuiet, staleStatement } from "../src/notifications";
import {
  fakeExportDeps,
  fakeIngestDeps,
  fakeLedgerDeps,
  fakeNotificationDeps,
  fakePlansDeps,
  fakeReconcileDeps,
  fakeUsers,
  NOW,
  USER_HEADER,
} from "./helpers/fake-ledger";

const IST = "Asia/Kolkata";
const at = (istTime: string) => new Date(`2026-12-14T${istTime}:00+05:30`);

describe("quiet hours", () => {
  const night = { from: "21:00", to: "09:00" };
  it.each([
    ["20:59", false],
    ["21:00", true],
    ["00:00", true],
    ["08:59", true],
    ["09:00", false],
    ["14:00", false],
  ])("%s IST → quiet=%s", (time, quiet) => {
    expect(isQuiet(at(time), night, IST)).toBe(quiet);
  });

  it("works within one day, and can be turned off", () => {
    expect(isQuiet(at("14:00"), { from: "13:00", to: "15:00" }, IST)).toBe(true);
    expect(isQuiet(at("15:00"), { from: "13:00", to: "15:00" }, IST)).toBe(false);
    expect(isQuiet(at("14:00"), { from: "14:00", to: "14:00" }, IST)).toBe(false);
  });
});

describe("overdue statement", () => {
  const rule = { enabled: true, stale_after_days: 15 };
  it("counts from the last covered day", () => {
    expect(staleStatement("2026-11-30", "2026-12-14", rule)).toBeNull();
    expect(staleStatement("2026-11-29", "2026-12-14", rule)).toEqual({
      kind: "statement_stale",
      coveredUpTo: "2026-11-29",
      daysAgo: 15,
    });
  });
  it("stays silent without a statement, when set to 0, or when the source is off", () => {
    expect(staleStatement(null, "2026-12-14", rule)).toBeNull();
    expect(staleStatement("2026-01-01", "2026-12-14", { ...rule, stale_after_days: 0 })).toBeNull();
    expect(staleStatement("2026-01-01", "2026-12-14", { ...rule, enabled: false })).toBeNull();
  });
});

it("the config refuses a time that doesn't exist", () => {
  const on = { enabled: true };
  const config = (from: string) => ({
    sources: {
      manual: on,
      statement: { ...on, stale_after_days: 15 },
      screenshot: on,
      sms: on,
      email: on,
      notification: on,
    },
    quiet_hours: { from, to: "09:00" },
  });
  expect(ingestionSchema.safeParse(config("21:00")).success).toBe(true);
  expect(ingestionSchema.safeParse(config("24:00")).success).toBe(false);
  expect(ingestionSchema.safeParse(config("9pm")).success).toBe(false);
});

describe("routes", () => {
  const TOKEN = "t".repeat(64);
  const headers = { authorization: `Bearer ${TOKEN}`, ...USER_HEADER };
  function setup() {
    const deps = fakeNotificationDeps();
    const app = buildApp({
      logger: createLogger("test", {
        level: "silent",
        destination: new Writable({ write: (_c, _e, cb) => cb() }),
      }),
      internalToken: TOKEN,
      users: fakeUsers(),
      statusRepo: { getStatus: async () => ({ schemaVersion: "3", dbTime: NOW }) },
      ledger: fakeLedgerDeps(),
      exports: fakeExportDeps(),
      reconcile: fakeReconcileDeps(),
      notifications: deps,
      ingest: fakeIngestDeps(),
      plans: fakePlansDeps(),
    });
    return { app, ...deps };
  }

  it("need the token", async () => {
    const { app, notifier } = setup();
    const due = await app.inject({ method: "GET", url: "/v1/notifications/due" });
    const sent = await app.inject({ method: "POST", url: "/v1/notifications/1/sent" });
    expect([due.statusCode, sent.statusCode]).toEqual([401, 401]);
    expect(notifier.due).not.toHaveBeenCalled();
    expect(notifier.markSent).not.toHaveBeenCalled();
  });

  it("list what is due and take the confirmation", async () => {
    const { app, notifier } = setup();
    const reminder = {
      id: 7,
      kind: "statement_stale" as const,
      coveredUpTo: "2026-11-29",
      daysAgo: 15,
    };
    notifier.due.mockResolvedValue([reminder]);
    const due = await app.inject({ method: "GET", url: "/v1/notifications/due", headers });
    expect(due.json()).toEqual({ notifications: [reminder] });
    const url = "/v1/notifications/7/sent";
    expect((await app.inject({ method: "POST", url, headers })).json()).toEqual({ ok: true });
    expect(notifier.markSent).toHaveBeenCalledWith(7);

    notifier.markSent.mockRejectedValue(new LedgerError("not_found"));
    expect((await app.inject({ method: "POST", url, headers })).statusCode).toBe(404);
    const bad = await app.inject({ method: "POST", url: "/v1/notifications/x/sent", headers });
    expect(bad.statusCode).toBe(400);
  });
});
