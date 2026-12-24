/**
 * What the bot is waiting for the user to type next (e.g. a new amount after
 * tapping Edit → Amount). One slot per user (D-047): the slot is the current
 * update's sender's. It lives in memory, so a restart just forgets it: the next
 * message is then a normal quick log.
 */
import { currentTelegramUser } from "./user";

export type EditKind = "amount" | "note" | "date" | "split";

export type PendingData =
  | {
      kind: EditKind;
      txId: string;
      /** The confirmation message to refresh once the value is saved. */
      chatId: number;
      messageId: number;
    }
  /** The address /export should send to. */
  | { kind: "email" }
  /** A monthly amount for this category's budget; 0 removes it. */
  | { kind: "budget"; categoryId: number; label: string; hasBudget: boolean }
  /**
   * A step of adding (billId null) or changing a bill. Adding keeps the answers so
   * far in `draft` and saves only after the last step.
   */
  | { kind: "bill"; billId: string | null; step: BillStep; draft: BillDraft };

export type BillStep = "name" | "day" | "notice" | "amount" | "months";
export interface BillDraft {
  name?: string;
  day?: number;
  noticeDays?: number;
  amountPaise?: number | null;
  /** Months picked so far, 1-12; empty = every month. */
  months?: number[];
}

export type Pending = PendingData & { expiresAt: number };

export const PENDING_TTL_MS = 5 * 60 * 1000;

export class PendingInput {
  private readonly slots = new Map<number, Pending>();

  constructor(private readonly clock: () => number = Date.now) {}

  set(p: PendingData): void {
    this.slots.set(currentTelegramUser(), { ...p, expiresAt: this.clock() + PENDING_TTL_MS });
  }

  /** The current user's entry if it hasn't expired (expired entries are dropped). */
  peek(): Pending | null {
    const user = currentTelegramUser();
    const slot = this.slots.get(user);
    if (slot && slot.expiresAt <= this.clock()) this.slots.delete(user);
    return this.slots.get(user) ?? null;
  }

  /** Clears the current user's slot; returns whether anything was waiting. */
  clear(): boolean {
    const had = this.peek() !== null;
    this.slots.delete(currentTelegramUser());
    return had;
  }
}
