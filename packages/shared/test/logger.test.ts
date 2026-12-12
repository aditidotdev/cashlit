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

  it("writes UTC ISO timestamps", () => {
    const { lines, destination } = capture();
    createLogger("test", { destination }).info("hello");
    expect(String(lines[0]?.time)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
});
