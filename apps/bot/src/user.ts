import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The Telegram user the bot is working for right now (D-047). Set once per
 * update (bot.ts) and per user by the notifier. The API client sends it with
 * every request, and the API answers for that user only. With none set the
 * client refuses to send, so nothing can go out for "nobody in particular".
 */
const current = new AsyncLocalStorage<number>();

export function runAsTelegramUser<T>(telegramId: number, fn: () => T): T {
  return current.run(telegramId, fn);
}

export function currentTelegramUser(): number {
  const id = current.getStore();
  if (id === undefined) throw new Error("no Telegram user in scope");
  return id;
}
