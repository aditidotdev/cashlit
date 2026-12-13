import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

/**
 * Field-level encryption for free text that names people or describes spending
 * (transaction notes, payee names, the export email). DECISIONS.md D-016/D-017.
 *
 * Token format: `v1.<iv>.<tag>.<ciphertext>`, each part base64url.
 * - AES-256-GCM, random 12-byte IV per value, 16-byte auth tag.
 * - The `purpose` (e.g. "transactions.note") is bound as additional authenticated
 *   data, so a value copied into another column fails to decrypt.
 * - The version prefix leaves room for key rotation (a v2 key alongside v1).
 */

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const B64URL = /^[A-Za-z0-9_-]*$/;
const PURPOSE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

export interface FieldCipher {
  encrypt(plain: string, purpose: string): string;
  decrypt(token: string, purpose: string): string;
  /** Keyed hash of a normalised payee name, for finding a payee without decrypting. */
  nameHash(name: string): string;
  /** Keyed hash of any exact value. `domain` keeps hashes of different things apart. */
  fingerprint(domain: string, value: string): string;
}

/** Thrown for any undecryptable value. The message never contains the value. */
export class DecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecryptError";
  }
}

/** "  Papa  Ji " → "papa ji". NFKC folds look-alike Unicode forms together. */
export function normaliseName(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

function parseKey(hex: string, label: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${label} must be 64 hex characters`);
  const key = Buffer.from(hex, "hex");
  if (key.length !== KEY_BYTES) throw new Error(`${label} must be ${KEY_BYTES} bytes`);
  return key;
}

function checkPurpose(purpose: string): void {
  if (!PURPOSE.test(purpose)) throw new Error("purpose must look like table.column");
}

function aad(purpose: string): Buffer {
  return Buffer.from(`${VERSION}:${purpose}`, "utf8");
}

export function createCipher(keys: { dataKey: string; indexKey: string }): FieldCipher {
  const dataKey = parseKey(keys.dataKey, "data key");
  const indexKey = parseKey(keys.indexKey, "index key");
  if (dataKey.equals(indexKey)) throw new Error("data key and index key must differ");

  return {
    encrypt(plain, purpose) {
      checkPurpose(purpose);
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", dataKey, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(aad(purpose));
      const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [VERSION, iv, tag, ct]
        .map((p) => (typeof p === "string" ? p : p.toString("base64url")))
        .join(".");
    },

    decrypt(token, purpose) {
      checkPurpose(purpose);
      const parts = token.split(".");
      if (parts.length !== 4) throw new DecryptError("malformed encrypted value");
      const [version, ivPart, tagPart, ctPart] = parts as [string, string, string, string];
      if (version !== VERSION) throw new DecryptError("unsupported encryption version");
      if (![ivPart, tagPart, ctPart].every((p) => B64URL.test(p))) {
        throw new DecryptError("malformed encrypted value");
      }
      const iv = Buffer.from(ivPart, "base64url");
      const tag = Buffer.from(tagPart, "base64url");
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        throw new DecryptError("malformed encrypted value");
      }
      try {
        const decipher = createDecipheriv("aes-256-gcm", dataKey, iv, { authTagLength: TAG_BYTES });
        decipher.setAAD(aad(purpose));
        decipher.setAuthTag(tag);
        const ct = Buffer.from(ctPart, "base64url");
        return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
      } catch {
        // Wrong key, wrong purpose or tampered data: GCM can't tell which, and neither do we.
        throw new DecryptError("decryption failed");
      }
    },

    nameHash(name) {
      const normalised = normaliseName(name);
      if (normalised.length === 0) throw new Error("cannot hash an empty name");
      // Domain prefix so the same key can later hash other kinds of value without collisions.
      return createHmac("sha256", indexKey).update(`payee_name:v1:${normalised}`).digest("hex");
    },

    fingerprint(domain, value) {
      if (!/^[a-z][a-z0-9_]*:v[0-9]+$/.test(domain)) throw new Error("domain must look like x:v1");
      return createHmac("sha256", indexKey).update(`${domain}:${value}`).digest("hex");
    },
  };
}
