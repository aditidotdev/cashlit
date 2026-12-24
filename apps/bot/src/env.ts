import { loadDotEnv, parseEnv } from "@cashlit/shared";
import { z } from "zod";

export const botEnvSchema = z.object({
  TELEGRAM_BOT_TOKEN: z
    .string()
    .regex(/^[0-9]{6,12}:[A-Za-z0-9_-]{30,}$/, "doesn't look like a BotFather token"),
  /** Comma-separated Telegram user IDs (D-047). Each must also be a user in the database. */
  ALLOWED_TELEGRAM_USER_IDS: z
    .string()
    .regex(
      /^\s*[1-9][0-9]{0,15}\s*(,\s*[1-9][0-9]{0,15}\s*){0,9}$/,
      "must be up to 10 Telegram user IDs, separated by commas",
    )
    .transform((s) => [...new Set(s.split(",").map((part) => Number(part.trim())))]),
  API_BASE_URL: z.url().default("http://127.0.0.1:3000"),
  API_INTERNAL_TOKEN: z.string().min(32, "must be at least 32 characters"),
  LOG_HASH_KEY: z.string().min(32, "must be at least 32 characters"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
});

export type BotEnv = z.infer<typeof botEnvSchema>;

export function loadBotEnv(): BotEnv {
  loadDotEnv();
  // The single-user name still works, so an older .env keeps running.
  if (process.env.ALLOWED_TELEGRAM_USER_IDS === undefined && process.env.ALLOWED_TELEGRAM_USER_ID)
    process.env.ALLOWED_TELEGRAM_USER_IDS = process.env.ALLOWED_TELEGRAM_USER_ID;
  return parseEnv(botEnvSchema);
}
