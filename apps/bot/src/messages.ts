import { formatIST } from "@cashlit/shared";
import type { ApiStatus } from "./api-client";

export function startReply(status: ApiStatus): string {
  return [
    "Cashlit is running ✅",
    `DB ok · schema v${status.schemaVersion ?? "?"} · ${formatIST(status.dbTimeUtc)}`,
  ].join("\n");
}

export const START_REPLY_API_DOWN =
  "Cashlit is running, but I can't reach the database right now ⚠️ Try again in a minute.";

export const FALLBACK_REPLY = "Only /start works for now. Expense logging arrives in Stage 1.";
