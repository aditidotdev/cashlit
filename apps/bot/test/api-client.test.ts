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
      baseUrl: "http://127.0.0.1:3000/",
      token: "secret-token",
      fetchFn: fakeFetch(200, body, seen),
    });
    await expect(api.getStatus()).resolves.toEqual(body);
    expect(seen.url).toBe("http://127.0.0.1:3000/v1/status");
    expect(seen.auth).toBe("Bearer secret-token");
  });

  it("throws ApiError on a non-2xx response", async () => {
    const api = createApiClient({ baseUrl: "http://x", token: "t", fetchFn: fakeFetch(401, {}) });
    await expect(api.getStatus()).rejects.toMatchObject({ name: "ApiError", statusCode: 401 });
  });

  it("throws ApiError on an unexpected body", async () => {
    const api = createApiClient({
      baseUrl: "http://x",
      token: "t",
      fetchFn: fakeFetch(200, { status: "weird" }),
    });
    await expect(api.getStatus()).rejects.toBeInstanceOf(ApiError);
  });

  it("throws ApiError when the API is unreachable, without leaking details", async () => {
    const api = createApiClient({
      baseUrl: "http://x",
      token: "t",
      fetchFn: (async () => {
        throw new TypeError("fetch failed: connect ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    await expect(api.getStatus()).rejects.toThrow("API unreachable: TypeError");
  });
});
