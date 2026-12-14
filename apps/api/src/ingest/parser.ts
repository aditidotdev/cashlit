import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { repoRoot } from "@cashlit/shared";
import { z } from "zod";

/** Why a screenshot wasn't turned into an entry. Codes of the Python parser. */
export const ISSUE_REASONS = [
  "no_amount",
  "no_reference",
  "no_direction",
  "no_date",
  "unclear",
  "not_completed",
  "unreadable",
] as const;
export type IssueReason = (typeof ISSUE_REASONS)[number];

const nullable = {
  amountPaise: z.number().int().positive().nullable(),
  direction: z.enum(["debit", "credit"]).nullable(),
  occurredAt: z.iso.datetime().nullable(),
  refNo: z
    .string()
    .regex(/^[0-9]{12}$/)
    .nullable(),
  payee: z.string().min(1).max(60).nullable(),
  note: z.string().min(1).max(200).nullable(),
};
export const partialFieldsSchema = z.strictObject(nullable);
/** What could be read. Any field may be missing. */
export type PartialFields = z.infer<typeof partialFieldsSchema>;

const fieldsSchema = z.strictObject({
  ...nullable,
  amountPaise: nullable.amountPaise.unwrap(),
  direction: nullable.direction.unwrap(),
  occurredAt: nullable.occurredAt.unwrap(),
  refNo: nullable.refNo.unwrap(),
});
/** A complete payment: only the payee and note may be missing. */
export type PaymentFields = z.infer<typeof fieldsSchema>;

const answerSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), fields: fieldsSchema }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum([...ISSUE_REASONS, "ocr_unavailable"]),
    fields: partialFieldsSchema,
  }),
]);

export type ParsedScreenshot =
  | { ok: true; fields: PaymentFields }
  | { ok: false; reason: IssueReason; fields: PartialFields };
export type ScreenshotParser = (image: Buffer) => Promise<ParsedScreenshot>;

/** The parser couldn't run at all. Says nothing about the image; trying again may work. */
export class ParserUnavailable extends Error {
  constructor(readonly code: "busy" | "parser_unavailable") {
    super(code);
    this.name = "ParserUnavailable";
  }
}

const COMMAND = [
  "uv",
  "run",
  "--quiet",
  "--project",
  resolve(repoRoot, "services/parser"),
  "--locked",
  "python",
  "-m",
  "cashlit_parser.screenshot",
];

/**
 * Runs the Python parser once. The image goes in through a pipe and the fields
 * come back through one, so nothing is written to disk. What the process prints
 * is never logged: it holds names and amounts.
 */
export function runScreenshotParser(
  image: Buffer,
  { command = COMMAND, timeoutMs = 20_000 }: { command?: string[]; timeoutMs?: number } = {},
): Promise<ParsedScreenshot> {
  return new Promise((done, fail) => {
    const unavailable = () => fail(new ParserUnavailable("parser_unavailable"));
    const [program, ...args] = command as [string, ...string[]];
    // detached: its own process group, so a timeout also stops Python and Tesseract.
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "ignore"], detached: true });
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
      unavailable();
    }, timeoutMs);

    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      out += d;
    });
    child.stdin.on("error", () => {}); // it may stop before reading everything
    child.stdin.end(image);
    child.on("error", () => {
      clearTimeout(timer);
      unavailable();
    });
    child.on("close", () => {
      clearTimeout(timer);
      let json: unknown;
      try {
        json = JSON.parse(out);
      } catch {
        return unavailable();
      }
      const answer = answerSchema.safeParse(json);
      if (!answer.success) return unavailable();
      const { data } = answer;
      if (data.ok) return done(data);
      if (data.error === "ocr_unavailable") return unavailable();
      done({ ok: false, reason: data.error, fields: data.fields });
    });
  });
}

/** One image at a time (OCR uses a whole core); refuses when too many are waiting. */
export function oneAtATime(parse: ScreenshotParser, maxWaiting = 5): ScreenshotParser {
  let last: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  return async (image) => {
    if (waiting >= maxWaiting) throw new ParserUnavailable("busy");
    waiting++;
    const turn = last.then(() => parse(image));
    last = turn.catch(() => {});
    try {
      return await turn;
    } finally {
      waiting--;
    }
  };
}
