/**
 * Setup helper: prints the Telegram user ID of whoever messages the bot, for
 * ALLOWED_TELEGRAM_USER_IDS in .env and `npm run users -- add`.
 *
 *   npm run whoami     then send any message to your bot from your phone.
 *
 * The ID is printed to this terminal only. It is not logged and the bot
 * sends no reply. Stop the main bot first (Telegram allows one poller).
 */
import { configureOutboundNetwork, loadDotEnv, parseEnv, redact } from "@cashlit/shared";
import { Bot } from "grammy";
import { z } from "zod";

configureOutboundNetwork();
loadDotEnv();
const env = parseEnv(z.object({ TELEGRAM_BOT_TOKEN: z.string().min(20) }));
const bot = new Bot(env.TELEGRAM_BOT_TOKEN);

bot.on("message", async (ctx) => {
  console.log("\nYour Telegram user ID is:", ctx.from.id);
  console.log(
    "Chat type:",
    ctx.chat.type,
    ctx.chat.type === "private" ? "(good)" : "(use a private chat)",
  );
  console.log("\nAdd it to ALLOWED_TELEGRAM_USER_IDS in .env (comma-separated), and run:");
  console.log("  npm run users -- add LABEL <that number>\n");
  await bot.stop();
});

try {
  await bot.api.deleteWebhook();
  console.log("Waiting for a message. Send anything to your bot from Telegram... (Ctrl+C to quit)");
  await bot.start({ allowed_updates: ["message"], drop_pending_updates: true });
} catch (err) {
  // Never print the raw error: grammY puts the bot token in request URLs.
  const e = err as Error & { error?: Error };
  console.error("Could not reach Telegram:", redact(e.message));
  if (e.error) console.error("Cause:", redact(e.error.message));
  process.exitCode = 1;
}
