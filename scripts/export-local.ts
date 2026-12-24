/**
 * Laptop only: writes the same CSV as /export to a file, without email.
 *
 *   npm run export:local -- --user LABEL
 *
 * LABEL is whose entries to export (`npm run users -- list`).
 * The file goes to data/exports/ (git-ignored), readable only by you (0600).
 * It holds notes and payees in plain text: delete it when you're done.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadDotEnv, parseEnv, repoRoot } from "@cashlit/shared";
import { z } from "zod";
import { loadAppConfig } from "../apps/api/src/config";
import { createCipher } from "../apps/api/src/crypto";
import { createDb } from "../apps/api/src/db/client";
import { buildCsv, exportFilename } from "../apps/api/src/ledger/export";
import { createLedgerRepo } from "../apps/api/src/ledger/repo";
import { asUser, createUsersRepo } from "../apps/api/src/users";

loadDotEnv();
const env = parseEnv(
  z.object({
    DATABASE_URL: z.string().min(1),
    DATA_ENCRYPTION_KEY: z.string().min(1),
    BLIND_INDEX_KEY: z.string().min(1),
  }),
);
const args = process.argv.slice(2);
const label = args[args.indexOf("--user") + 1];
if (!args.includes("--user") || label === undefined) {
  console.error("Usage: npm run export:local -- --user LABEL");
  process.exit(1);
}
const { db, close } = createDb(env.DATABASE_URL, { max: 1 });

try {
  const user = await createUsersRepo(db).byLabel(label);
  if (!user) throw new Error("NoSuchUser");
  const repo = createLedgerRepo(
    db,
    createCipher({ dataKey: env.DATA_ENCRYPTION_KEY, indexKey: env.BLIND_INDEX_KEY }),
    loadAppConfig(),
    asUser(user.id),
  );
  const [rows, categories] = await Promise.all([repo.exportRows(), repo.listCategories()]);
  const dir = resolve(repoRoot, "data/exports");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = resolve(dir, exportFilename(new Date()));
  writeFileSync(file, buildCsv(rows, categories), { mode: 0o600 });
  chmodSync(file, 0o600); // also when the file already existed
  console.log(`Wrote ${rows.length} entries to ${file}`);
  console.log("It has notes and payees in plain text: delete it when you're done.");
} catch (err) {
  const name = (err as Error).message === "NoSuchUser" ? `no user "${label}"` : (err as Error).name;
  console.error("Export failed:", name);
  process.exitCode = 1;
} finally {
  await close();
}
