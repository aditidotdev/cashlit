/**
 * One-off setup helper: prints YOUR Telegram user ID so you can put it in
 * .env as ALLOWED_TELEGRAM_USER_ID.
 *
 *   npm run whoami     then send any message to your bot from your phone.
 *
 * The ID is printed to this terminal only. It is not logged and the bot
 * sends no reply. Stop the main bot first (Telegram allows one poller).
 */
import { loadDotEnv, parseEnv } from "@paisa/shared";
import { Bot } from "grammy";
import { z } from "zod";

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
  console.log("\nPut it in .env as: ALLOWED_TELEGRAM_USER_ID=<that number>\n");
  await bot.stop();
});

await bot.api.deleteWebhook();
console.log("Waiting for a message. Send anything to your bot from Telegram... (Ctrl+C to quit)");
await bot.start({ allowed_updates: ["message"], drop_pending_updates: true });
