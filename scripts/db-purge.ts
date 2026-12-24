/**
 * Laptop only: permanently erases every entry, payee, statement line,
 * audit row and setting, of every user.
 *
 *   npm run db:purge
 *
 * /delete_all in the bot only hides entries (with undo); this is the real wipe.
 * Categories, accounts and the users themselves stay. There is no undo: export first if unsure
 * (npm run export:local). It must be run by hand in a terminal.
 */
import { createInterface } from "node:readline/promises";
import { loadDotEnv, parseEnv } from "@cashlit/shared";
import { z } from "zod";
import { createDb } from "../apps/api/src/db/client";
import { databaseName, ledgerCounts, purgeLedger } from "../apps/api/src/ledger/purge";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("db:purge must be run by hand in a terminal. Nothing was changed.");
  process.exit(1);
}

loadDotEnv();
const env = parseEnv(z.object({ DATABASE_URL: z.string().min(1) }));
const name = databaseName(env.DATABASE_URL);
const { db, close } = createDb(env.DATABASE_URL, { max: 1 });

try {
  const counts = await ledgerCounts(db);
  console.log(`\nDatabase "${name}" holds:`);
  for (const [table, n] of Object.entries(counts)) console.log(`  ${table.padEnd(18)} ${n}`);
  console.log(
    "\nThis erases all of it for good, for every user. Categories, accounts and users are kept.",
  );
  console.log("Export first if you might want it: npm run export:local\n");

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const typed = (await rl.question(`Type the database name (${name}) to confirm: `)).trim();
  rl.close();
  if (typed !== name) {
    console.log("That doesn't match. Nothing was changed.");
    process.exitCode = 1;
  } else {
    await purgeLedger(db);
    console.log("Done. The ledger is empty.");
  }
} catch (err) {
  console.error("Purge failed:", (err as Error).name);
  process.exitCode = 1;
} finally {
  await close();
}
