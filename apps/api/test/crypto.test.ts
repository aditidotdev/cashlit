import { parseEnv } from "@cashlit/shared";
import { describe, expect, it } from "vitest";
import { createCipher, DecryptError, normaliseName } from "../src/crypto";
import { apiEnvSchema } from "../src/env";

const DATA_KEY = "a1".repeat(32);
const INDEX_KEY = "b2".repeat(32);
const OTHER_KEY = "c3".repeat(32);
const NOTE = "transactions.note";

const cipher = createCipher({ dataKey: DATA_KEY, indexKey: INDEX_KEY });

/** Flips one bit in a base64url part of the token. */
function tamper(token: string, partIndex: 1 | 2 | 3): string {
  const parts = token.split(".");
  const bytes = Buffer.from(parts[partIndex] as string, "base64url");
  bytes[0] = (bytes[0] as number) ^ 0x01;
  parts[partIndex] = bytes.toString("base64url");
  return parts.join(".");
}

describe("encrypt / decrypt", () => {
  it.each([
    ["plain text", "masala chai with Rohit"],
    ["Hindi", "पापा से मिले"],
    ["emoji", "🍵 chai ☕"],
    ["empty string", ""],
    ["200 chars", "x".repeat(200)],
  ])("round-trips %s", (_label, text) => {
    expect(cipher.decrypt(cipher.encrypt(text, NOTE), NOTE)).toBe(text);
  });

  it("has the v1.<iv>.<tag>.<ct> shape and never contains the plaintext", () => {
    const token = cipher.encrypt("masala chai", NOTE);
    expect(token).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
    expect(token).not.toContain("masala");
  });

  it("gives a different ciphertext each time (random IV)", () => {
    expect(cipher.encrypt("chai", NOTE)).not.toBe(cipher.encrypt("chai", NOTE));
  });

  it.each([
    ["IV", 1],
    ["auth tag", 2],
    ["ciphertext", 3],
  ] as const)("rejects a tampered %s", (_label, part) => {
    const token = cipher.encrypt("masala chai", NOTE);
    expect(() => cipher.decrypt(tamper(token, part), NOTE)).toThrow(DecryptError);
  });

  it("rejects the wrong key", () => {
    const token = cipher.encrypt("masala chai", NOTE);
    const other = createCipher({ dataKey: OTHER_KEY, indexKey: INDEX_KEY });
    expect(() => other.decrypt(token, NOTE)).toThrow("decryption failed");
  });

  it("rejects a value moved to another column (purpose is bound)", () => {
    const token = cipher.encrypt("papa", "payees.display_name");
    expect(() => cipher.decrypt(token, NOTE)).toThrow("decryption failed");
  });

  it.each([
    ["unknown version", (t: string) => t.replace(/^v1\./, "v9.")],
    ["missing part", (t: string) => t.split(".").slice(0, 3).join(".")],
    ["extra part", (t: string) => `${t}.AAAA`],
    ["non-base64url characters", (t: string) => t.replace(/\.([^.]+)$/, ".abc+/=")],
    ["truncated IV", (t: string) => t.replace(/^v1\.[^.]{4}/, "v1.")],
  ])("rejects a malformed token: %s", (_label, mangle) => {
    const token = cipher.encrypt("masala chai", NOTE);
    expect(() => cipher.decrypt(mangle(token), NOTE)).toThrow(DecryptError);
  });

  it("error messages never contain the plaintext or token", () => {
    const token = cipher.encrypt("masala chai", NOTE);
    try {
      cipher.decrypt(tamper(token, 3), NOTE);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain("masala");
      expect((err as Error).message).not.toContain(token);
    }
  });

  it("rejects a badly formed purpose", () => {
    expect(() => cipher.encrypt("x", "note")).toThrow(/purpose/);
    expect(() => cipher.encrypt("x", "Transactions.Note")).toThrow(/purpose/);
  });
});

describe("nameHash (blind index)", () => {
  it("is the same for names that differ only in case and spacing", () => {
    expect(cipher.nameHash(" Papa ")).toBe(cipher.nameHash("papa"));
    expect(cipher.nameHash("Papa  Ji")).toBe(cipher.nameHash("papa ji"));
  });

  it("differs for different names", () => {
    expect(cipher.nameHash("papa")).not.toBe(cipher.nameHash("mama"));
  });

  it("depends on the index key, so it can't be computed without it", () => {
    const other = createCipher({ dataKey: DATA_KEY, indexKey: OTHER_KEY });
    expect(other.nameHash("papa")).not.toBe(cipher.nameHash("papa"));
  });

  it("is 64 hex characters and refuses an empty name", () => {
    expect(cipher.nameHash("papa")).toMatch(/^[0-9a-f]{64}$/);
    expect(() => cipher.nameHash("   ")).toThrow(/empty/);
  });

  it("normaliseName folds Unicode look-alikes (NFKC)", () => {
    expect(normaliseName("ＰＡＰＡ")).toBe("papa"); // full-width letters
  });
});

describe("key checks", () => {
  it("refuses short, non-hex or identical keys", () => {
    expect(() => createCipher({ dataKey: "ab", indexKey: INDEX_KEY })).toThrow(/64 hex/);
    expect(() => createCipher({ dataKey: "zz".repeat(32), indexKey: INDEX_KEY })).toThrow(/64 hex/);
    expect(() => createCipher({ dataKey: DATA_KEY, indexKey: DATA_KEY })).toThrow(/must differ/);
  });

  describe("API env", () => {
    const base = {
      API_INTERNAL_TOKEN: "t".repeat(64),
      DATABASE_URL: "postgres://u:p@127.0.0.1:5432/cashlit",
      DATA_ENCRYPTION_KEY: DATA_KEY,
      BLIND_INDEX_KEY: INDEX_KEY,
    };

    it("accepts two different 64-hex keys", () => {
      expect(parseEnv(apiEnvSchema, base).DATA_ENCRYPTION_KEY).toBe(DATA_KEY);
    });

    it("rejects a missing or short key, naming the variable but not the value", () => {
      const short = "ab".repeat(10);
      expect(() => parseEnv(apiEnvSchema, { ...base, DATA_ENCRYPTION_KEY: short })).toThrow(
        /DATA_ENCRYPTION_KEY: must be 64 hex characters/,
      );
      expect(() => parseEnv(apiEnvSchema, { ...base, DATA_ENCRYPTION_KEY: short })).not.toThrow(
        short,
      );
      expect(() => parseEnv(apiEnvSchema, { ...base, BLIND_INDEX_KEY: undefined })).toThrow(
        /BLIND_INDEX_KEY/,
      );
    });

    it("rejects the same key twice (even in different case)", () => {
      expect(() =>
        parseEnv(apiEnvSchema, { ...base, BLIND_INDEX_KEY: DATA_KEY.toUpperCase() }),
      ).toThrow(/BLIND_INDEX_KEY: must differ from DATA_ENCRYPTION_KEY/);
    });
  });
});
