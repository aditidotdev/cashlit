import { loadDotEnv, parseEnv } from "@cashlit/shared";
import { z } from "zod";

/** Hosts the API may bind to: localhost, or a Tailscale (CGNAT 100.64.0.0/10) address. */
export function isAllowedBindHost(host: string): boolean {
  if (host === "127.0.0.1" || host === "::1" || host === "localhost") return true;
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [b, c, d] = m.slice(1).map(Number) as [number, number, number];
  return b >= 64 && b <= 127 && c <= 255 && d <= 255;
}

const hexKey = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex characters (generate with: openssl rand -hex 32)");

export const apiEnvSchema = z
  .object({
    API_HOST: z
      .string()
      .default("127.0.0.1")
      .refine(isAllowedBindHost, "must be 127.0.0.1, ::1 or a Tailscale 100.x address"),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    API_INTERNAL_TOKEN: z.string().min(32, "must be at least 32 characters"),
    DATABASE_URL: z.url().refine((u) => u.startsWith("postgres"), "must be a postgres:// URL"),
    LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
    // Field encryption (DECISIONS.md D-016/D-017). Lose these and encrypted notes are gone.
    DATA_ENCRYPTION_KEY: hexKey,
    BLIND_INDEX_KEY: hexKey,
  })
  .refine((e) => e.DATA_ENCRYPTION_KEY.toLowerCase() !== e.BLIND_INDEX_KEY.toLowerCase(), {
    path: ["BLIND_INDEX_KEY"],
    message: "must differ from DATA_ENCRYPTION_KEY",
  });

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export function loadApiEnv(): ApiEnv {
  loadDotEnv();
  return parseEnv(apiEnvSchema);
}
