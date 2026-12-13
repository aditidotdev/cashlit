/**
 * Laptop only: imports a bank statement.
 *
 *   npm run statement:import -- data/inbox/FILE.xlsx [--keep]
 *
 * Reads the file here, shows what would happen, and asks. On "y" everything is
 * saved in one step and the file is deleted (--keep leaves it). On "n" or any
 * error nothing is saved and the file stays. The API must be running.
 * Payees are shown on this screen only.
 */
import { spawn } from "node:child_process";
import { unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { loadDotEnv, parseEnv, repoRoot } from "@cashlit/shared";
import { z } from "zod";
import type { ImportReport, StatementInput } from "../apps/api/src/reconcile";
import { previewText, rejectionText } from "../apps/api/src/reconcile/preview";

/** A message for the user; nothing else is printed for it. */
class Stop extends Error {}

const PASSWORD_TRIES = 3;
/** A long statement takes several seconds: every entry goes through the audited write path. */
const API_TIMEOUT_MS = 120_000;

async function ask(question: string, hidden = false): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stdout.write(chunk, encoding);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  rl.once("SIGINT", () => {
    rl.close();
    console.log("\nStopped. Nothing was saved.");
    process.exit(130);
  });
  const answer = rl.question(question);
  muted = hidden;
  const text = await answer;
  rl.close();
  if (hidden) process.stdout.write("\n");
  return text;
}

type Parsed = ({ ok: true } & StatementInput) | { ok: false; error: string; row: number | null };

/** Runs the Python parser. The password goes through its stdin, never its arguments. */
function runParser(file: string, password: string): Promise<Parsed> {
  return new Promise((done, fail) => {
    const child = spawn(
      "uv",
      [
        "run",
        "--quiet",
        "--project",
        resolve(repoRoot, "services/parser"),
        "--locked",
        "python",
        "-m",
        "cashlit_parser.statement",
        file,
        "--json",
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      out += d;
    });
    child.stdin.on("error", () => {}); // a file without a password never reads it
    child.stdin.end(`${password}\n`);
    child.on("error", () => fail(new Stop("Couldn't start the parser: is uv installed?")));
    child.on("close", () => {
      try {
        done(JSON.parse(out) as Parsed);
      } catch {
        fail(new Stop("The parser gave no answer. Nothing was saved."));
      }
    });
  });
}

async function readStatement(file: string): Promise<StatementInput> {
  let parsed = await runParser(file, "");
  for (let i = 0; i < PASSWORD_TRIES && !parsed.ok && parsed.error === "wrong_password"; i++) {
    if (i > 0) console.log("That password doesn't open the file. Try again.");
    parsed = await runParser(file, await ask("File password (not shown, not saved): ", true));
  }
  if (!parsed.ok) throw new Stop(rejectionText(parsed.error, parsed.row, null));
  const { ok: _ok, lines, ...rest } = parsed;
  return {
    ...rest,
    // Only what the API accepts ("recognised" is for statement:check).
    lines: lines.map((l) => ({
      row: l.row,
      date: l.date,
      direction: l.direction,
      amountPaise: l.amountPaise,
      balancePaise: l.balancePaise,
      method: l.method,
      refNo: l.refNo,
      payee: l.payee,
      upiId: l.upiId,
      note: l.note,
      kind: l.kind,
    })),
  };
}

async function send(
  env: { API_BASE_URL: string; API_INTERNAL_TOKEN: string },
  statement: StatementInput,
  dryRun: boolean,
): Promise<ImportReport> {
  let res: Response;
  let body: Record<string, unknown> | null;
  try {
    res = await fetch(`${env.API_BASE_URL.replace(/\/+$/, "")}/v1/statements/import`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.API_INTERNAL_TOKEN}`,
        "content-type": "application/json",
        "x-cashlit-actor": "script",
      },
      body: JSON.stringify({ dryRun, statement }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new Stop(
      dryRun
        ? "Can't reach the API. Start Cashlit (npm run dev) and try again."
        : "Lost the connection to the API. The file was kept: run this again, lines already saved are ignored.",
    );
  }
  if (res.ok) return body as unknown as ImportReport;
  if (body?.error === "statement_rejected") {
    throw new Stop(
      rejectionText(String(body.reason), body.row as number | null, body.day as string | null),
    );
  }
  // Field names and codes only: the API never echoes values.
  const field = typeof body?.field === "string" ? ` (${body.field})` : "";
  throw new Stop(`The API refused the statement: ${String(body?.error ?? res.status)}${field}.`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const keep = args.includes("--keep");
  const files = args.filter((a) => a !== "--keep");
  if (files.length !== 1 || files[0]?.startsWith("-")) {
    throw new Stop("Usage: npm run statement:import -- data/inbox/FILE.xlsx [--keep]");
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Stop("statement:import must be run by hand in a terminal. Nothing was saved.");
  }
  loadDotEnv();
  const env = parseEnv(
    z.object({
      API_BASE_URL: z.url().default("http://127.0.0.1:3000"),
      API_INTERNAL_TOKEN: z.string().min(32),
    }),
  );
  // npm runs scripts from the repo root; INIT_CWD is where the command was typed.
  const file = resolve(process.env.INIT_CWD ?? ".", files[0] as string);

  const statement = await readStatement(file);
  const preview = await send(env, statement, true);
  console.log(`\n${previewText(preview, statement.lines)}\n`);

  const afterwards = keep ? "The file is kept." : "The file is deleted afterwards.";
  const yes = (await ask(`Import this? ${afterwards} [y/N] `)).trim().toLowerCase();
  if (yes !== "y" && yes !== "yes") {
    console.log("Nothing was saved. The file is still there.");
    return;
  }
  const { counts } = await send(env, statement, false);
  console.log(
    `Imported: ${counts.matched} matched, ${counts.added} added, ${counts.held} to confirm.`,
  );
  if (keep) {
    console.log("The file was kept. Delete it when you're done: it has your full statement.");
  } else {
    try {
      unlinkSync(file);
      console.log("The statement file was deleted.");
    } catch {
      console.error("Couldn't delete the statement file: please delete it yourself.");
      process.exitCode = 1;
    }
  }
}

try {
  await main();
} catch (err) {
  // Unexpected errors can quote data: name the type only.
  console.error(err instanceof Stop ? err.message : `Failed: ${(err as Error).name}`);
  process.exitCode = 1;
}
