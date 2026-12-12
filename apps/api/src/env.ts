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

const schema = z.object({
  API_HOST: z
    .string()
    .default("127.0.0.1")
    .refine(isAllowedBindHost, "must be 127.0.0.1, ::1 or a Tailscale 100.x address"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  API_INTERNAL_TOKEN: z.string().min(32, "must be at least 32 characters"),
  DATABASE_URL: z.url().refine((u) => u.startsWith("postgres"), "must be a postgres:// URL"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
});

export type ApiEnv = z.infer<typeof schema>;

export function loadApiEnv(): ApiEnv {
  loadDotEnv();
  return parseEnv(schema);
}
