import { createHash, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppConfig } from "../config";
import type { FieldCipher } from "../crypto";
import type { Db } from "../db/client";
import { auditLog, ingestionIssues, notifications, transactions } from "../db/schema";
import { type Actor, type Executor, LedgerError } from "../ledger/repo";
import { dayOf } from "../reconcile/days";
import { createStore } from "../reconcile/store";
import type { UserScope } from "../users";
import type { IssueReason, PartialFields, PaymentFields, ScreenshotParser } from "./parser";

/**
 * Google Pay screenshots (D-040 to D-042). A readable one becomes an entry at
 * once; anything else goes to the review queue. The bot tells the owner either way.
 * The image is never stored or logged.
 */

export const ISSUE_FIELDS_PURPOSE = "ingestion_issues.fields";
const SOURCE = "screenshot";

export type IngestResult =
  | { result: "saved" | "duplicate" }
  | { result: "review"; reason: IssueReason };

export interface ScreenshotIngest {
  /** Throws ParserUnavailable when the image couldn't be looked at. */
  ingest(image: Buffer, actor: Actor): Promise<IngestResult>;
  /** The owner has dealt with an unreadable screenshot. changed = false if already closed. */
  dismiss(issueId: string, actor: Actor): Promise<{ changed: boolean }>;
}

export function createScreenshotIngest(
  db: Db,
  cipher: FieldCipher,
  config: AppConfig,
  parse: ScreenshotParser,
  user: UserScope,
): ScreenshotIngest {
  const tz = config.ledger.display_timezone;

  /** `event` makes the key unique: sharing again deserves an answer again. */
  const tell = (tx: Executor, kind: string, payload: Record<string, unknown>) =>
    tx
      .insert(notifications)
      .values({ userId: user(), kind, dedupeKey: `${kind}:${randomUUID()}`, payload });

  async function closeIssue(
    tx: Executor,
    where: ReturnType<typeof eq>,
    resolution: "dismissed" | "retried",
    actor: Actor,
  ): Promise<boolean> {
    const closed = await tx
      .update(ingestionIssues)
      .set({ resolution, resolvedAt: sql`now()` })
      .where(and(eq(ingestionIssues.userId, user()), where, isNull(ingestionIssues.resolvedAt)))
      .returning();
    for (const after of closed) {
      await tx.insert(auditLog).values({
        userId: user(),
        entityType: "ingestion_issue",
        entityId: after.id,
        action: "update",
        actor,
        before: { ...after, resolution: null, resolvedAt: null },
        after,
      });
    }
    return closed.length > 0;
  }

  /** The entry this payment already has, whatever it came from. Undone ones count too. */
  async function known(tx: Executor, f: PaymentFields): Promise<string | null> {
    const [row] = await tx
      .select({ id: transactions.id })
      .from(transactions)
      // Not the amount: the owner may have corrected it, and a UPI ID is used for one payment.
      .where(
        and(
          eq(transactions.userId, user()),
          eq(transactions.refNo, f.refNo),
          eq(transactions.direction, f.direction),
        ),
      )
      .orderBy(sql`${transactions.deletedAt} is not null`, transactions.createdAt)
      .limit(1);
    return row?.id ?? null;
  }

  async function save(
    tx: Executor,
    f: PaymentFields,
    contentKey: string,
    actor: Actor,
  ): Promise<IngestResult> {
    const store = createStore(tx, cipher, config, actor, user);
    // Imports and review answers wait here too, so none of them can add the same payment now.
    await store.lock();
    const existing = await known(tx, f);
    if (existing !== null) {
      const { details } = await store.detailsOfCopy(existing);
      if (details.payee !== null && f.payee !== null) {
        const bank = { name: details.payee, upiId: details.upiId };
        await store.repo.linkPayees(bank, { name: f.payee, upiId: null });
      }
      await closeIssue(tx, eq(ingestionIssues.contentKey, contentKey), "retried", actor);
      await tell(tx, "screenshot_known", { transactionId: existing });
      return { result: "duplicate" };
    }

    const occurredAt = new Date(f.occurredAt);
    const { created, transaction } = await store.repo.create(
      {
        amountPaise: f.amountPaise,
        direction: f.direction,
        occurredAt,
        paymentMethod: "upi",
        // Like a name from the bank: not typed by the owner, so never shown in a chat.
        bankPayee: f.payee === null ? null : { name: f.payee, upiId: null },
        note: f.note,
        refNo: f.refNo,
        source: SOURCE,
        clientRef: `upi:${f.direction}:${f.refNo}`,
      },
      actor,
    );
    await closeIssue(tx, eq(ingestionIssues.contentKey, contentKey), "retried", actor);

    const account = await store.accountId();
    const day = dayOf(occurredAt, tz);
    const typedToo = (await store.unlinkedEntries(account, day, day)).some(
      (e) =>
        e.source === "manual" &&
        e.refNo === null &&
        e.direction === f.direction &&
        e.amountPaise === f.amountPaise,
    );
    await tell(tx, created ? "screenshot_saved" : "screenshot_known", {
      transactionId: transaction.id,
      typedToo,
    });
    await store.settle(account);
    return { result: created ? "saved" : "duplicate" };
  }

  async function queue(
    tx: Executor,
    reason: IssueReason,
    fields: PartialFields,
    contentKey: string,
    actor: Actor,
  ): Promise<IngestResult> {
    await createStore(tx, cipher, config, actor, user).lock();
    const [open] = await tx
      .select({ id: ingestionIssues.id })
      .from(ingestionIssues)
      .where(
        and(
          eq(ingestionIssues.userId, user()),
          eq(ingestionIssues.contentKey, contentKey),
          isNull(ingestionIssues.resolvedAt),
        ),
      );
    let issueId = open?.id;
    if (issueId === undefined) {
      const [issue] = await tx
        .insert(ingestionIssues)
        .values({
          userId: user(),
          source: SOURCE,
          reason,
          contentKey,
          fieldsEnc: cipher.encrypt(JSON.stringify(fields), ISSUE_FIELDS_PURPOSE),
        })
        .returning();
      if (!issue) throw new Error("issue not inserted");
      issueId = issue.id;
      await tx.insert(auditLog).values({
        userId: user(),
        entityType: "ingestion_issue",
        entityId: issue.id,
        action: "create",
        actor,
        after: issue,
      });
    }
    await tell(tx, "screenshot_unread", { issueId });
    return { result: "review", reason };
  }

  return {
    async ingest(image, actor) {
      const contentKey = cipher.fingerprint(
        "screenshot:v1",
        createHash("sha256").update(image).digest("hex"),
      );
      const parsed = await parse(image);
      if (!parsed.ok) {
        return db.transaction((tx) => queue(tx, parsed.reason, parsed.fields, contentKey, actor));
      }
      try {
        return await db.transaction((tx) => save(tx, parsed.fields, contentKey, actor));
      } catch (err) {
        // Read cleanly, but not a value the ledger accepts (a date in the future, say).
        const field = err instanceof LedgerError && err.code === "invalid" ? err.field : undefined;
        const reason =
          field === "occurredAt" ? "no_date" : field === "amountPaise" ? "no_amount" : null;
        if (reason === null) throw err;
        return db.transaction((tx) => queue(tx, reason, parsed.fields, contentKey, actor));
      }
    },

    async dismiss(issueId, actor) {
      return db.transaction(async (tx) => {
        const [issue] = await tx
          .select({ id: ingestionIssues.id })
          .from(ingestionIssues)
          .where(and(eq(ingestionIssues.userId, user()), eq(ingestionIssues.id, issueId)));
        if (!issue) throw new LedgerError("not_found");
        const changed = await closeIssue(tx, eq(ingestionIssues.id, issueId), "dismissed", actor);
        return { changed };
      });
    },
  };
}
