import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src";

function capture() {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk, _enc, cb) {
      for (const line of chunk.toString().split("\n").filter(Boolean)) lines.push(JSON.parse(line));
      cb();
    },
  });
  return { lines, destination };
}

describe("createLogger", () => {
  it("redacts message strings, merged objects and child bindings", () => {
    const { lines, destination } = capture();
    const log = createLogger("test", { level: "info", destination });
    const child = log.child({ payee: "RAMESH KUMAR", source: "sms" });

    child.info({ sms: "A/C X1234 debited", amount_paise: 25000 }, "paid ramesh.k@okaxis");

    const raw = JSON.stringify(lines);
    expect(raw).not.toContain("RAMESH");
    expect(raw).not.toContain("okaxis");
    expect(raw).not.toContain("X1234");
    expect(lines[0]).toMatchObject({
      level: "info",
      service: "test",
      source: "sms",
      amount_paise: 25000,
      sms: "[REDACTED:key]",
      payee: "[REDACTED:key]",
      msg: "paid [REDACTED:upi_id]",
    });
  });

  it("redacts grandchild bindings and keeps parent bindings", () => {
    const { lines, destination } = capture();
    const log = createLogger("test", { destination });
    log.child({ source: "sms" }).child({ payee: "X Y", reqId: "r1" }).info("hi");
    expect(lines[0]).toMatchObject({ source: "sms", reqId: "r1", payee: "[REDACTED:key]" });
    expect(JSON.stringify(lines[0])).not.toContain("X Y");
  });

  it("writes UTC ISO timestamps", () => {
    const { lines, destination } = capture();
    createLogger("test", { destination }).info("hello");
    expect(String(lines[0]?.time)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
});

describe("createLogger serializers", () => {
  it("keeps useful request/response/error fields but redacts their values", () => {
    const { lines, destination } = capture();
    const log = createLogger("test", { destination });
    log.info({ req: { method: "GET", url: "/v1/x?upi=ramesh.k@okaxis", ip: "127.0.0.1" } }, "in");
    log.info({ res: { statusCode: 200, headers: { secret: "x" } } }, "out");
    log.error({ err: new Error("bad payee ramesh.k@okaxis") }, "boom");

    expect(lines[0]?.req).toEqual({
      method: "GET",
      url: "/v1/x?upi=[REDACTED:upi_id]",
      remoteAddress: "127.0.0.1",
    });
    expect(lines[1]?.res).toEqual({ statusCode: 200 });
    expect(JSON.stringify(lines[2])).not.toContain("okaxis");
    expect(lines[2]?.err).toMatchObject({ message: "bad payee [REDACTED:upi_id]" });
  });
});

describe("createLogger with grammY-style errors", () => {
  it("redacts the bot token from a nested cause (HttpError.error)", () => {
    const { lines, destination } = capture();
    const token = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake12";
    const cause = new Error(`request to https://api.telegram.org/bot${token}/deleteWebhook failed`);
    const err = Object.assign(new Error("Network request for 'deleteWebhook' failed!"), {
      error: cause,
    });
    createLogger("test", { destination }).fatal({ err }, "fatal error");
    const raw = JSON.stringify(lines);
    expect(raw).not.toContain("AAFake");
    expect(raw).toContain("bot[REDACTED:bot_token]/deleteWebhook");
  });
});
