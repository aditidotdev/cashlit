/**
 * What the bot is waiting for the user to type next (e.g. a new amount after
 * tapping Edit → Amount). One slot is enough for a single-user bot. It lives in
 * memory, so a restart just forgets it: the next message is then a normal quick log.
 */

export type PendingKind = "amount" | "note" | "date";

export interface Pending {
  kind: PendingKind;
  txId: string;
  /** The confirmation message to refresh once the value is saved. */
  chatId: number;
  messageId: number;
  expiresAt: number;
}

export const PENDING_TTL_MS = 5 * 60 * 1000;

export class PendingInput {
  private slot: Pending | null = null;

  constructor(private readonly clock: () => number = Date.now) {}

  set(p: Omit<Pending, "expiresAt">): void {
    this.slot = { ...p, expiresAt: this.clock() + PENDING_TTL_MS };
  }

  /** The current entry if it hasn't expired (expired entries are dropped). */
  peek(): Pending | null {
    if (this.slot && this.slot.expiresAt <= this.clock()) this.slot = null;
    return this.slot;
  }

  /** Clears the slot; returns whether anything was waiting. */
  clear(): boolean {
    const had = this.peek() !== null;
    this.slot = null;
    return had;
  }
}
