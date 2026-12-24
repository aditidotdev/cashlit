import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { isAllowedBindHost } from "../src/env";
import type { StatusRepo } from "../src/status";
import {
  fakeExportDeps,
  fakeIngestDeps,
  fakeLedgerDeps,
  fakeNotificationDeps,
  fakePlansDeps,
  fakeReconcileDeps,
  fakeUsers,
} from "./helpers/fake-ledger";

const TOKEN = "t".repeat(64);
const silent = createLogger("test", {
  level: "silent",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

function app(repo: StatusRepo) {
  return buildApp({
    logger: silent,
    internalToken: TOKEN,
    users: fakeUsers(),
    statusRepo: repo,
    ledger: fakeLedgerDeps(),
    exports: fakeExportDeps(),
    reconcile: fakeReconcileDeps(),
    notifications: fakeNotificationDeps(),
    ingest: fakeIngestDeps(),
    plans: fakePlansDeps(),
  });
}

const okRepo: StatusRepo = {
  getStatus: async () => ({ schemaVersion: "1", dbTime: new Date("2026-12-12T12:35:00Z") }),
};

describe("API", () => {
  it("GET /v1/health is public", async () => {
    const res = await app(okRepo).inject({ method: "GET", url: "/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it.each([
    ["no header", undefined],
    ["wrong token", `Bearer ${"x".repeat(64)}`],
    ["wrong scheme", `Basic ${TOKEN}`],
  ])("GET /v1/status rejects %s", async (_label, authorization) => {
    const res = await app(okRepo).inject({
      method: "GET",
      url: "/v1/status",
      headers: authorization ? { authorization } : {},
    });
    expect(res.statusCode).toBe(401);
  });

  it("unknown routes also require the token (no route discovery)", async () => {
    const res = await app(okRepo).inject({ method: "GET", url: "/v1/nope" });
    expect(res.statusCode).toBe(401);
  });

  it("GET /v1/status returns the schema version and DB time in UTC", async () => {
    const res = await app(okRepo).inject({
      method: "GET",
      url: "/v1/status",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: "ok",
      db: "ok",
      schemaVersion: "1",
      dbTimeUtc: "2026-12-12T12:35:00.000Z",
    });
  });

  it("GET /v1/status returns 503 when the DB is down", async () => {
    const down: StatusRepo = {
      getStatus: async () => {
        throw new Error("connection refused");
      },
    };
    const res = await app(down).inject({
      method: "GET",
      url: "/v1/status",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: "degraded", db: "down" });
  });
});

describe("isAllowedBindHost", () => {
  it.each(["127.0.0.1", "::1", "localhost", "100.64.0.1", "100.101.102.103", "100.127.255.255"])(
    "allows %s",
    (host) => expect(isAllowedBindHost(host)).toBe(true),
  );
  it.each(["0.0.0.0", "::", "192.168.1.5", "100.63.0.1", "100.128.0.1", "example.com", ""])(
    "refuses %s",
    (host) => expect(isAllowedBindHost(host)).toBe(false),
  );
});
