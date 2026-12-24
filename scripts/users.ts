/**
 * Laptop only: who may use Cashlit (D-047).
 *
 *   npm run users -- list
 *   npm run users -- add LABEL TELEGRAM_ID     a new user, with no data yet
 *   npm run users -- claim LABEL TELEGRAM_ID   gives existing data (label "owner") its Telegram ID
 *   npm run users -- token LABEL               a new phone token for screenshots (the old one stops)
 *   npm run users -- disable LABEL | enable LABEL
 *
 * LABEL is a short handle such as "me" or "brother": lowercase letters, digits,
 * - and _. Not a real name. The bot also needs the Telegram ID in
 * ALLOWED_TELEGRAM_USER_IDS in .env (get it with `npm run whoami`).
 *
 * A token is printed once, here only. Put it in that person's HTTP Shortcuts
 * and don't keep it anywhere else: only its hash is stored.
 */
import { loadDotEnv, parseEnv } from "@cashlit/shared";
import { z } from "zod";
import { createDb } from "../apps/api/src/db/client";
import { createUsersRepo, type User, UserError } from "../apps/api/src/users";

const USAGE = `Usage:
  npm run users -- list
  npm run users -- add LABEL TELEGRAM_ID
  npm run users -- claim LABEL TELEGRAM_ID
  npm run users -- token LABEL
  npm run users -- disable LABEL
  npm run users -- enable LABEL`;

const MESSAGES: Record<UserError["code"], string> = {
  invalid_label:
    "The label must be 1-20 lowercase letters, digits, - or _, starting with a letter.",
  invalid_telegram_id: "That isn't a Telegram user ID (a positive number; see npm run whoami).",
  taken: "That label or Telegram ID already belongs to someone.",
  not_found: "No user with that label. See: npm run users -- list",
};

const show = (u: User) =>
  `  ${u.label.padEnd(20)} ${u.telegramId === null ? "(no Telegram ID)" : String(u.telegramId)}${
    u.disabled ? "  off" : ""
  }`;

loadDotEnv();
const env = parseEnv(z.object({ DATABASE_URL: z.string().min(1) }));
const [command, label, idText] = process.argv.slice(2);
const telegramId = Number(idText);
const { db, close } = createDb(env.DATABASE_URL, { max: 1 });
const users = createUsersRepo(db);

try {
  if (command === "list") {
    const all = await users.list();
    console.log(all.length === 0 ? "No users yet." : all.map(show).join("\n"));
  } else if (command === "add" && label && idText) {
    console.log(`Added:\n${show(await users.add(telegramId, label))}`);
    console.log("Also put the Telegram ID in ALLOWED_TELEGRAM_USER_IDS in .env, then restart.");
  } else if (command === "claim" && label && idText) {
    console.log(`Claimed:\n${show(await users.claim(label, telegramId))}`);
  } else if (command === "token" && label) {
    const token = await users.newIngestToken(label);
    console.log(`\nPhone token for "${label}" (shown once):\n\n  ${token}\n`);
    console.log("Put it in their HTTP Shortcuts as: Authorization: Bearer <token>");
  } else if ((command === "disable" || command === "enable") && label) {
    console.log(show(await users.setDisabled(label, command === "disable")));
  } else {
    console.log(USAGE);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err instanceof UserError ? MESSAGES[err.code] : `Failed: ${(err as Error).name}`);
  process.exitCode = 1;
} finally {
  await close();
}
