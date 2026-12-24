import { describe, expect, it } from "vitest";
import { ApiError, createApiClient } from "../src/api-client";

const body = { status: "ok", db: "ok", schemaVersion: "1", dbTimeUtc: "2026-12-12T12:35:00.000Z" };

function fakeFetch(status: number, json: unknown, seen: { url?: string; auth?: string } = {}) {
  return (async (url: string, init: RequestInit) => {
    seen.url = url;
    seen.auth = (init.headers as Record<string, string>).authorization;
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
}

describe("api client", () => {
  it("sends the bearer token and parses /v1/status", async () => {
    const seen: { url?: string; auth?: string } = {};
    const api = createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://127.0.0.1:3000/",
      token: "secret-token",
      fetchFn: fakeFetch(200, body, seen),
    });
    await expect(api.getStatus()).resolves.toEqual(body);
    expect(seen.url).toBe("http://127.0.0.1:3000/v1/status");
    expect(seen.auth).toBe("Bearer secret-token");
  });

  it("throws ApiError on a non-2xx response", async () => {
    const api = createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://x",
      token: "t",
      fetchFn: fakeFetch(401, {}),
    });
    await expect(api.getStatus()).rejects.toMatchObject({ name: "ApiError", statusCode: 401 });
  });

  it("throws ApiError on an unexpected body", async () => {
    const api = createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://x",
      token: "t",
      fetchFn: fakeFetch(200, { status: "weird" }),
    });
    await expect(api.getStatus()).rejects.toBeInstanceOf(ApiError);
  });

  it("throws ApiError when the API is unreachable, without leaking details", async () => {
    const api = createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://x",
      token: "t",
      fetchFn: (async () => {
        throw new TypeError("fetch failed: connect ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    await expect(api.getStatus()).rejects.toThrow("API unreachable: TypeError");
  });
});

describe("api client: ledger calls", () => {
  const TXID = "0b6c5a3e-6f1d-4c1e-9a43-1f2d3c4b5a69";
  const transaction = {
    id: TXID,
    amountPaise: 25000,
    amount: "₹250",
    direction: "debit",
    occurredAt: "2026-12-13T08:30:00.000Z",
    paymentMethod: "upi",
    account: { slug: "sbi_savings", label: "SBI savings" },
    category: null,
    payeeName: null,
    payeeFromBank: false,
    parts: [],
    note: "chai",
    source: "manual",
    status: "unconfirmed",
    deleted: false,
    createdAt: "2026-12-13T08:30:00.000Z",
    updatedAt: "2026-12-13T08:30:00.000Z",
  };

  interface Seen {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  }
  function recorder(status: number, json: unknown) {
    const seen: Seen = {};
    const fetchFn = (async (url: string, init: RequestInit) => {
      Object.assign(seen, {
        url,
        method: init.method,
        headers: init.headers as Record<string, string>,
        body: init.body as string | undefined,
      });
      return new Response(JSON.stringify(json), { status });
    }) as unknown as typeof fetch;
    return {
      seen,
      api: createApiClient({ telegramUser: () => 111, baseUrl: "http://api", token: "t", fetchFn }),
    };
  }

  it("quickLog posts text + clientRef as the bot and returns the saved entry", async () => {
    const { seen, api } = recorder(201, { created: true, needsCategory: true, transaction });
    const r = await api.quickLog("250 chai", "tg:1:2");
    expect(r).toMatchObject({ kind: "saved", created: true, needsCategory: true });
    expect(seen).toMatchObject({ url: "http://api/v1/quick-log", method: "POST" });
    expect(JSON.parse(seen.body as string)).toEqual({ text: "250 chai", clientRef: "tg:1:2" });
    expect(seen.headers?.["x-cashlit-actor"]).toBe("bot");
    expect(seen.headers?.["content-type"]).toBe("application/json");
  });

  it("quickLog turns a 422 into an 'unparseable' result", async () => {
    const { api } = recorder(422, { error: "unparseable", reason: "no_amount" });
    await expect(api.quickLog("hello", "tg:1:3")).resolves.toEqual({
      kind: "unparseable",
      reason: "no_amount",
    });
  });

  it("bodiless calls (Undo, Restore) send no content-type", async () => {
    const { seen, api } = recorder(200, {
      changed: true,
      transaction: { ...transaction, deleted: true },
    });
    await api.deleteTransaction(TXID);
    expect(seen).toMatchObject({ method: "DELETE", url: `http://api/v1/transactions/${TXID}` });
    expect(seen.headers?.["content-type"]).toBeUndefined();
    expect(seen.body).toBeUndefined();
  });

  it("updateTransaction returns 'invalid' with the field for a 400", async () => {
    const { api } = recorder(400, { error: "invalid", field: "amountText" });
    await expect(api.updateTransaction(TXID, { amountText: "abc" })).resolves.toEqual({
      kind: "invalid",
      field: "amountText",
    });
  });

  it("errors carry the API's code (404 not_found, 409 deleted)", async () => {
    await expect(
      recorder(404, { error: "not_found" }).api.getTransaction(TXID),
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "not_found",
    });
    await expect(
      recorder(409, { error: "deleted" }).api.updateTransaction(TXID, { note: "x" }),
    ).rejects.toMatchObject({ statusCode: 409, code: "deleted" });
  });

  it("listCategories passes the direction", async () => {
    const { seen, api } = recorder(200, {
      categories: [
        { id: 1, slug: "food", name: "Food", emoji: "🍽️", kind: "expense", parentId: null },
      ],
    });
    expect(await api.listCategories("debit")).toHaveLength(1);
    expect(seen.url).toBe("http://api/v1/categories?direction=debit");
  });

  it("export email: get, save, and 'invalid' for a 400", async () => {
    expect(await recorder(200, { email: null }).api.getExportEmail()).toBeNull();
    const ok = recorder(200, { email: "r***@gmail.com" });
    expect(await ok.api.setExportEmail("rohit.k@gmail.com")).toEqual({
      kind: "saved",
      masked: "r***@gmail.com",
    });
    expect(ok.seen).toMatchObject({ method: "PUT", url: "http://api/v1/settings/export-email" });
    expect(JSON.parse(ok.seen.body as string)).toEqual({ email: "rohit.k@gmail.com" });
    const bad = recorder(400, { error: "invalid", field: "email" });
    expect(await bad.api.setExportEmail("nope")).toEqual({ kind: "invalid" });
  });

  it("sendExport surfaces the API's code (503 email_not_configured)", async () => {
    await expect(
      recorder(503, { error: "email_not_configured" }).api.sendExport(),
    ).rejects.toMatchObject({ statusCode: 503, code: "email_not_configured" });
    const ok = recorder(200, { rows: 3, to: "r***@gmail.com" });
    expect(await ok.api.sendExport()).toEqual({ rows: 3, to: "r***@gmail.com" });
    expect(ok.seen).toMatchObject({ method: "POST", url: "http://api/v1/export" });
  });

  it("deleteAll sends the confirm phrase; restoreAll the batch; count reads the number", async () => {
    const del = recorder(200, { batchId: TXID, count: 4 });
    expect(await del.api.deleteAll()).toEqual({ batchId: TXID, count: 4 });
    expect(del.seen.url).toBe("http://api/v1/delete-all");
    expect(JSON.parse(del.seen.body as string)).toEqual({ confirm: "DELETE ALL" });
    const res = recorder(200, { count: 4 });
    expect(await res.api.restoreAll(TXID)).toEqual({ count: 4 });
    expect(JSON.parse(res.seen.body as string)).toEqual({ batchId: TXID });
    expect(await recorder(200, { count: 9 }).api.countTransactions()).toBe(9);
  });

  it("rejects a response that doesn't match the expected shape", async () => {
    const { api } = recorder(200, { transaction: { id: TXID } });
    await expect(api.getTransaction(TXID)).rejects.toThrow("unexpected response");
  });
});

describe("api client: summary", () => {
  it("fetches and validates a summary", async () => {
    let url = "";
    const body = {
      period: "week",
      firstDay: "2026-12-07",
      lastDay: "2026-12-13",
      startUtc: "2026-12-06T18:30:00.000Z",
      endUtc: "2026-12-13T18:30:00.000Z",
      debit: { totalPaise: 0, total: "₹0", count: 0, byCategory: [] },
      credit: { totalPaise: 0, total: "₹0", count: 0, byCategory: [] },
      moved: { totalPaise: 0, total: "₹0", count: 0 },
      count: 0,
    };
    const api = createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://api",
      token: "t",
      fetchFn: (async (u: string) => {
        url = u;
        return new Response(JSON.stringify(body), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect((await api.getSummary("week")).firstDay).toBe("2026-12-07");
    expect(url).toBe("http://api/v1/summary?period=week");
  });
});
