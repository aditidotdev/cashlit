import { loadDotEnv, parseEnv } from "@cashlit/shared";
import { z } from "zod";

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z
    .string()
    .regex(/^[0-9]{6,12}:[A-Za-z0-9_-]{30,}$/, "doesn't look like a BotFather token"),
  ALLOWED_TELEGRAM_USER_ID: z.coerce.number().int().positive(),
  API_BASE_URL: z.url().default("http://127.0.0.1:3000"),
  API_INTERNAL_TOKEN: z.string().min(32, "must be at least 32 characters"),
  LOG_HASH_KEY: z.string().min(32, "must be at least 32 characters"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
});

export type BotEnv = z.infer<typeof schema>;

export function loadBotEnv(): BotEnv {
  loadDotEnv();
  return parseEnv(schema);
}
