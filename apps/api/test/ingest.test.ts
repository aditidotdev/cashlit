import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import { apiEnvSchema } from "../src/env";
import {
  oneAtATime,
  type ParsedScreenshot,
  ParserUnavailable,
  runScreenshotParser,
} from "../src/ingest/parser";
import { LedgerError } from "../src/ledger/repo";
import {
  fakeExportDeps,
  fakeIngestDeps,
  fakeLedgerDeps,
  fakeNotificationDeps,
  fakeReconcileDeps,
  INGEST_TOKEN,
  NOW,
  sampleView,
  TX_ID,
} from "./helpers/fake-ledger";

const API_TOKEN = "t".repeat(64);
const URL = "/v1/ingest/screenshot";
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("ROHIT rohit.k@okaxis 634812345678"),
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("x")]);

function setup(over: { token?: undefined } | object = {}) {
  const lines: string[] = [];
  const ingest = { ...fakeIngestDeps(), ...over };
  const notifications = fakeNotificationDeps();
  const app = buildApp({
    logger: createLogger("test", {
      destination: new Writable({
        write(chunk, _e, cb) {
          lines.push(chunk.toString());
          cb();
        },
      }),
    }),
    internalToken: API_TOKEN,
    statusRepo: { getStatus: async () => ({ schemaVersion: "5", dbTime: NOW }) },
    ledger: fakeLedgerDeps(),
    exports: fakeExportDeps(),
    reconcile: fakeReconcileDeps(),
    notifications,
    ingest,
  });
  const share = (
    payload: Buffer | string | undefined,
    { token = INGEST_TOKEN, type = "image/png", url = URL }: Record<string, string> = {},
  ) =>
    app.inject({
      method: "POST",
      url,
      payload,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(type ? { "content-type": type } : {}),
      },
    });
  return { app, share, log: () => lines.join(""), ...ingest, ...notifications };
}

describe("POST /v1/ingest/screenshot: who may use it", () => {
  it.each([
    ["no token", ""],
    ["a wrong token", "x".repeat(64)],
    ["the bot's token", API_TOKEN],
  ])("refuses %s", async (_label, token) => {
    const { share, screenshots, log } = setup();
    const res = await share(PNG, { token });
    expect([res.statusCode, res.json()]).toEqual([401, { error: "unauthorized" }]);
    expect(screenshots.ingest).not.toHaveBeenCalled();
    expect(log()).toContain("auth_rejected");
  });

  it("checks the token before the size, so strangers can't send large bodies", async () => {
    const { share } = setup();
    const res = await share(Buffer.alloc(6 * 1024 * 1024), { token: "x".repeat(64) });
    expect(res.statusCode).toBe(401);
  });

  it.each([
    ["GET", "/v1/status"],
    ["GET", "/v1/transactions"],
    ["POST", "/v1/delete-all"],
    ["GET", "/v1/notifications/due?scope=instant"],
    ["POST", `/v1/review/issues/${TX_ID}/dismiss`],
    ["GET", "/v1/ingest/screenshot/../../status"],
    ["GET", "/v1/ingest/screenshot/%2e%2e/%2e%2e/status"],
    ["GET", URL],
  ] as const)("the phone's token doesn't open %s %s", async (method, url) => {
    const { app } = setup();
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${INGEST_TOKEN}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it("doesn't exist without a token in .env", async () => {
    const { share, screenshots } = setup({ token: undefined });
    expect((await share(PNG)).statusCode).toBe(401);
    expect((await share(PNG, { token: API_TOKEN })).statusCode).toBe(404);
    expect((await share(PNG, { token: "undefined" })).statusCode).toBe(401);
    expect(screenshots.ingest).not.toHaveBeenCalled();
  });
});

describe("POST /v1/ingest/screenshot: what it takes", () => {
  it.each([
    ["png", PNG, "image/png"],
    ["jpeg", JPEG, "image/jpeg"],
  ])("a %s", async (_label, image, type) => {
    const { share, screenshots } = setup();
    const res = await share(image, { type });
    expect([res.statusCode, res.json()]).toEqual([201, { result: "saved" }]);
    expect(screenshots.ingest).toHaveBeenCalledExactlyOnceWith(image, "api");
  });

  it("the path with a slash at the end, as a proxy may send it", async () => {
    const { share } = setup();
    expect((await share(PNG, { url: `${URL}/` })).statusCode).toBe(201);
    expect((await share(PNG, { url: `${URL}/`, token: API_TOKEN })).statusCode).toBe(401);
  });

  it.each([
    ["another type", "{}", "application/json", 415],
    ["text", "hello", "text/plain", 415],
    ["a form", "a=b", "application/x-www-form-urlencoded", 415],
    ["no type", PNG, "", 415],
    ["something that only claims to be a PNG", "GIF89a", "image/png", 415],
    ["nothing", undefined, "image/png", 400],
    ["more than 5 MB", Buffer.alloc(5 * 1024 * 1024 + 1, PNG), "image/png", 413],
  ])("not %s", async (_label, payload, type, status) => {
    const { share, screenshots } = setup();
    expect((await share(payload, { type })).statusCode).toBe(status);
    expect(screenshots.ingest).not.toHaveBeenCalled();
  });

  it("images are accepted nowhere else", async () => {
    const { share } = setup();
    const res = await share(PNG, { url: "/v1/quick-log", token: API_TOKEN });
    expect(res.statusCode).toBe(415);
  });
});

describe("POST /v1/ingest/screenshot: what it answers", () => {
  it("says what happened and nothing about the payment", async () => {
    const { share, screenshots, log } = setup();
    screenshots.ingest.mockResolvedValueOnce({ result: "duplicate" });
    const again = await share(PNG);
    expect([again.statusCode, again.json()]).toEqual([200, { result: "duplicate" }]);
    screenshots.ingest.mockResolvedValueOnce({ result: "review", reason: "no_amount" });
    const unread = await share(PNG);
    expect([unread.statusCode, unread.json()]).toEqual([
      202,
      { result: "review", reason: "no_amount" },
    ]);
    expect(log()).toContain("screenshot_ingest");
    expect(log()).not.toMatch(/ROHIT|okaxis|634812345678/);
  });

  it.each(["busy", "parser_unavailable"] as const)("503 when the parser is %s", async (code) => {
    const { share, screenshots } = setup();
    screenshots.ingest.mockRejectedValue(new ParserUnavailable(code));
    const res = await share(PNG);
    expect([res.statusCode, res.json()]).toEqual([503, { error: code }]);
  });

  it("an unexpected error says nothing, in the answer or the log", async () => {
    const { share, screenshots, log } = setup();
    screenshots.ingest.mockRejectedValue(new Error("insert failed: ROHIT KUMAR"));
    const res = await share(PNG);
    expect([res.statusCode, res.json()]).toEqual([500, { error: "internal" }]);
    expect(log()).not.toContain("ROHIT");
  });
});

describe("routes for the bot", () => {
  const headers = { authorization: `Bearer ${API_TOKEN}` };

  it("news about screenshots", async () => {
    const { app, notifier } = setup();
    notifier.instant.mockResolvedValue([
      { id: 1, kind: "screenshot_saved", transaction: sampleView(), typedToo: true },
      {
        id: 2,
        kind: "screenshot_unread",
        reason: "no_reference",
        amountPaise: 25_000,
        occurredAt: NOW,
      },
    ]);
    const res = await app.inject({ url: "/v1/notifications/due?scope=instant", headers });
    expect(res.json()).toMatchObject({
      notifications: [
        { id: 1, kind: "screenshot_saved", typedToo: true, transaction: { amount: "₹250" } },
        { id: 2, reason: "no_reference", amount: "₹250", occurredAt: NOW.toISOString() },
      ],
    });
    expect(notifier.due).not.toHaveBeenCalled();
    const bad = await app.inject({ url: "/v1/notifications/due?scope=x", headers });
    expect(bad.statusCode).toBe(400);
  });

  it("dismissing an unreadable screenshot", async () => {
    const { app, screenshots } = setup();
    const post = (id: string) =>
      app.inject({ method: "POST", url: `/v1/review/issues/${id}/dismiss`, headers });
    expect((await post(TX_ID)).json()).toEqual({ changed: true });
    expect((await post("x")).statusCode).toBe(400);
    screenshots.dismiss.mockRejectedValue(new LedgerError("not_found"));
    expect((await post(TX_ID)).statusCode).toBe(404);
  });
});

describe("the parser process", () => {
  const fields = {
    amountPaise: 25000,
    direction: "debit",
    occurredAt: "2026-12-14T08:35:00Z",
    refNo: "634812345678",
    payee: null,
    note: "chai",
  };
  /** Stands in for Python: reads the image, then prints `out`. */
  const prints = (out: string) => [
    process.execPath,
    "-e",
    `process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(out)}))`,
  ];
  const run = (command: string[], timeoutMs = 5000) =>
    runScreenshotParser(PNG, { command, timeoutMs });

  it("passes on the fields, or the reason there are none", async () => {
    expect(await run(prints(JSON.stringify({ ok: true, fields })))).toEqual({ ok: true, fields });
    const partial = { ...fields, refNo: null };
    expect(
      await run(prints(JSON.stringify({ ok: false, error: "no_reference", fields: partial }))),
    ).toEqual({ ok: false, reason: "no_reference", fields: partial });
  });

  it.each([
    ["no answer", ""],
    ["something else", "Traceback: ROHIT"],
    ["a payment without an ID", JSON.stringify({ ok: true, fields: { ...fields, refNo: null } })],
    [
      "an amount with decimals",
      JSON.stringify({ ok: true, fields: { ...fields, amountPaise: 1.5 } }),
    ],
    ["an unknown field", JSON.stringify({ ok: true, fields: { ...fields, upiId: "a@b" } })],
    ["no Tesseract", JSON.stringify({ ok: false, error: "ocr_unavailable", fields })],
  ])("doesn't trust %s", async (_label, out) => {
    await expect(run(prints(out))).rejects.toMatchObject({ code: "parser_unavailable" });
  });

  it("gives up when it is missing or too slow", async () => {
    await expect(run(["/nonexistent/uv"])).rejects.toMatchObject({ code: "parser_unavailable" });
    const started = Date.now();
    await expect(
      run([process.execPath, "-e", "setInterval(() => {}, 1000)"], 300),
    ).rejects.toMatchObject({ code: "parser_unavailable" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("reads one image at a time and turns the rest away when too many wait", async () => {
    const answer: ParsedScreenshot = {
      ok: false,
      reason: "unreadable",
      fields: { ...fields, direction: null },
    };
    let release = () => {};
    const parse = vi.fn(
      () => new Promise<ParsedScreenshot>((done) => (release = () => done(answer))),
    );
    const queued = oneAtATime(parse, 2);
    const first = queued(PNG);
    const second = queued(PNG);
    await expect(queued(PNG)).rejects.toMatchObject({ code: "busy" });
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
    release();
    await first;
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(2));
    release();
    expect(await second).toEqual(answer);

    parse.mockRejectedValueOnce(new Error("x"));
    await expect(queued(PNG)).rejects.toThrow("x");
    const after = queued(PNG); // a failure doesn't block the next one
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(4));
    release();
    expect(await after).toEqual(answer);
  });
});

describe("INGEST_TOKEN", () => {
  const env = {
    API_INTERNAL_TOKEN: API_TOKEN,
    DATABASE_URL: "postgres://u:p@127.0.0.1/cashlit",
    DATA_ENCRYPTION_KEY: "a1".repeat(32),
    BLIND_INDEX_KEY: "b2".repeat(32),
  };
  it("is optional, long enough, and not the API's token", () => {
    expect(apiEnvSchema.parse(env).INGEST_TOKEN).toBeUndefined();
    expect(apiEnvSchema.parse({ ...env, INGEST_TOKEN: "" }).INGEST_TOKEN).toBeUndefined();
    expect(apiEnvSchema.parse({ ...env, INGEST_TOKEN }).INGEST_TOKEN).toBe(INGEST_TOKEN);
    expect(apiEnvSchema.safeParse({ ...env, INGEST_TOKEN: "short" }).success).toBe(false);
    expect(apiEnvSchema.safeParse({ ...env, INGEST_TOKEN: API_TOKEN }).success).toBe(false);
  });
});
