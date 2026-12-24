/**
 * Inline-button payloads. Telegram limits callback_data to 64 bytes, so each
 * action is a short prefix plus a transaction uuid and small numeric ids.
 * Decoding is strict: anything that doesn't match exactly is ignored.
 */

import { REVIEW_ANSWERS, type ReviewAnswer } from "./api-client";

export const EDIT_FIELDS = ["amount", "note", "date", "dir", "method", "split"] as const;
export type EditField = (typeof EDIT_FIELDS)[number];

/** Buttons that act on one entry. */
export type TxAction =
  | { type: "undo"; txId: string }
  | { type: "restore"; txId: string }
  | { type: "edit"; txId: string }
  | { type: "done"; txId: string }
  | { type: "editField"; txId: string; field: EditField }
  | { type: "pickCategory"; txId: string }
  | { type: "pickChild"; txId: string; parentId: number }
  | { type: "setCategory"; txId: string; categoryId: number }
  | { type: "setMethod"; txId: string; method: string }
  /** The same three steps for one part of a split entry. */
  | { type: "pickPart"; txId: string; position: number }
  | { type: "pickPartChild"; txId: string; position: number; parentId: number }
  | { type: "setPartCategory"; txId: string; position: number; categoryId: number };

/** Buttons of the /export and /delete_all flows. */
export type BulkAction =
  | { type: "exportSend" }
  | { type: "exportChange" }
  | { type: "exportCancel" }
  | { type: "deleteAllYes" }
  | { type: "deleteAllNo" }
  | { type: "deleteAllUndo"; batchId: string };

/** Buttons on /review cards. The category ones work like their TxAction twins, then move on. */
export type ReviewAction =
  /** Under the weekly summary: sends the first card. */
  | { type: "reviewStart" }
  | { type: "reviewAnswer"; reviewId: string; answer: ReviewAnswer }
  | { type: "reviewCategory"; txId: string; categoryId: number }
  | { type: "reviewParent"; txId: string; parentId: number }
  | { type: "reviewBack"; txId: string }
  | { type: "reviewSkip"; txId: string }
  /** An unreadable screenshot is dealt with. */
  | { type: "reviewDismiss"; issueId: string };

export const BILL_FIELDS = ["name", "day", "notice", "amount", "months"] as const;
export type BillField = (typeof BILL_FIELDS)[number];

/**
 * Buttons of /budgets and /bills. The steps of adding a bill keep their draft in
 * PendingInput, so these buttons carry only the choice.
 */
export type PlanAction =
  | { type: "budgetList" }
  | { type: "budgetAdd" }
  /** Asks for the amount of this category's budget. */
  | { type: "budgetPick"; categoryId: number }
  | { type: "billList" }
  | { type: "billAdd" }
  | { type: "billEdit"; billId: string }
  | { type: "billField"; billId: string; field: BillField }
  | { type: "billRemove"; billId: string }
  | { type: "billRestore"; billId: string }
  | { type: "billNotice"; days: number }
  | { type: "billNoAmount" }
  /** 0: every month. */
  | { type: "billMonth"; month: number }
  | { type: "billMonthsDone" };

export type Action = TxAction | BulkAction | ReviewAction | PlanAction;

export const isReview = (a: Action): a is ReviewAction => a.type.startsWith("review");
export const isPlan = (a: Action): a is PlanAction =>
  a.type.startsWith("budget") || a.type.startsWith("bill");
export const isBulk = (a: Action): a is BulkAction => !isReview(a) && !isPlan(a) && !("txId" in a);

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ID = "[1-9][0-9]{0,4}";
const POSITION = "[1-9][0-9]?";
const METHOD = "[a-z][a-z0-9_]{0,19}";
const NOTICE = "[0-9]|1[0-9]|20";
const MONTH = "[0-9]|1[0-2]";
const MAX_BYTES = 64;

export function encode(action: Action): string {
  let data: string;
  switch (action.type) {
    case "undo":
      data = `u:${action.txId}`;
      break;
    case "restore":
      data = `r:${action.txId}`;
      break;
    case "edit":
      data = `e:${action.txId}`;
      break;
    case "done":
      data = `x:${action.txId}`;
      break;
    case "editField":
      data = `ef:${action.txId}:${action.field}`;
      break;
    case "pickCategory":
      data = `c:${action.txId}`;
      break;
    case "pickChild":
      data = `cp:${action.txId}:${action.parentId}`;
      break;
    case "setCategory":
      data = `cs:${action.txId}:${action.categoryId}`;
      break;
    case "setMethod":
      data = `m:${action.txId}:${action.method}`;
      break;
    case "pickPart":
      data = `pt:${action.txId}:${action.position}`;
      break;
    case "pickPartChild":
      data = `pp:${action.txId}:${action.position}:${action.parentId}`;
      break;
    case "setPartCategory":
      data = `ps:${action.txId}:${action.position}:${action.categoryId}`;
      break;
    case "exportSend":
      data = "ex:send";
      break;
    case "exportChange":
      data = "ex:change";
      break;
    case "exportCancel":
      data = "ex:cancel";
      break;
    case "deleteAllYes":
      data = "da:yes";
      break;
    case "deleteAllNo":
      data = "da:no";
      break;
    case "deleteAllUndo":
      data = `da:undo:${action.batchId}`;
      break;
    case "reviewStart":
      data = "rs";
      break;
    case "reviewAnswer":
      data = `ra:${action.reviewId}:${action.answer}`;
      break;
    case "reviewCategory":
      data = `rc:${action.txId}:${action.categoryId}`;
      break;
    case "reviewParent":
      data = `rp:${action.txId}:${action.parentId}`;
      break;
    case "reviewBack":
      data = `rb:${action.txId}`;
      break;
    case "reviewSkip":
      data = `rk:${action.txId}`;
      break;
    case "reviewDismiss":
      data = `rd:${action.issueId}`;
      break;
    case "budgetList":
      data = "bg";
      break;
    case "budgetAdd":
      data = "bg:add";
      break;
    case "budgetPick":
      data = `bg:e:${action.categoryId}`;
      break;
    case "billList":
      data = "bl";
      break;
    case "billAdd":
      data = "bl:add";
      break;
    case "billEdit":
      data = `bl:e:${action.billId}`;
      break;
    case "billField":
      data = `bl:f:${action.billId}:${action.field}`;
      break;
    case "billRemove":
      data = `bl:d:${action.billId}`;
      break;
    case "billRestore":
      data = `bl:r:${action.billId}`;
      break;
    case "billNotice":
      data = `bl:n:${action.days}`;
      break;
    case "billNoAmount":
      data = "bl:na";
      break;
    case "billMonth":
      data = `bl:m:${action.month}`;
      break;
    case "billMonthsDone":
      data = "bl:md";
      break;
  }
  if (Buffer.byteLength(data, "utf8") > MAX_BYTES) throw new Error("callback data over 64 bytes");
  return data;
}

const patterns: [RegExp, (m: RegExpExecArray) => Action][] = [
  [new RegExp(`^u:(${UUID})$`), (m) => ({ type: "undo", txId: m[1] as string })],
  [new RegExp(`^r:(${UUID})$`), (m) => ({ type: "restore", txId: m[1] as string })],
  [new RegExp(`^e:(${UUID})$`), (m) => ({ type: "edit", txId: m[1] as string })],
  [new RegExp(`^x:(${UUID})$`), (m) => ({ type: "done", txId: m[1] as string })],
  [
    new RegExp(`^ef:(${UUID}):(${EDIT_FIELDS.join("|")})$`),
    (m) => ({ type: "editField", txId: m[1] as string, field: m[2] as EditField }),
  ],
  [new RegExp(`^c:(${UUID})$`), (m) => ({ type: "pickCategory", txId: m[1] as string })],
  [
    new RegExp(`^cp:(${UUID}):(${ID})$`),
    (m) => ({ type: "pickChild", txId: m[1] as string, parentId: Number(m[2]) }),
  ],
  [
    new RegExp(`^cs:(${UUID}):(${ID})$`),
    (m) => ({ type: "setCategory", txId: m[1] as string, categoryId: Number(m[2]) }),
  ],
  [
    new RegExp(`^m:(${UUID}):(${METHOD})$`),
    (m) => ({ type: "setMethod", txId: m[1] as string, method: m[2] as string }),
  ],
  [
    new RegExp(`^pt:(${UUID}):(${POSITION})$`),
    (m) => ({ type: "pickPart", txId: m[1] as string, position: Number(m[2]) }),
  ],
  [
    new RegExp(`^pp:(${UUID}):(${POSITION}):(${ID})$`),
    (m) => ({
      type: "pickPartChild",
      txId: m[1] as string,
      position: Number(m[2]),
      parentId: Number(m[3]),
    }),
  ],
  [
    new RegExp(`^ps:(${UUID}):(${POSITION}):(${ID})$`),
    (m) => ({
      type: "setPartCategory",
      txId: m[1] as string,
      position: Number(m[2]),
      categoryId: Number(m[3]),
    }),
  ],
  [/^ex:send$/, () => ({ type: "exportSend" })],
  [/^ex:change$/, () => ({ type: "exportChange" })],
  [/^ex:cancel$/, () => ({ type: "exportCancel" })],
  [/^da:yes$/, () => ({ type: "deleteAllYes" })],
  [/^da:no$/, () => ({ type: "deleteAllNo" })],
  [new RegExp(`^da:undo:(${UUID})$`), (m) => ({ type: "deleteAllUndo", batchId: m[1] as string })],
  [
    new RegExp(`^ra:(${UUID}):(${REVIEW_ANSWERS.join("|")})$`),
    (m) => ({
      type: "reviewAnswer",
      reviewId: m[1] as string,
      answer: m[2] as ReviewAnswer,
    }),
  ],
  [
    new RegExp(`^rc:(${UUID}):(${ID})$`),
    (m) => ({ type: "reviewCategory", txId: m[1] as string, categoryId: Number(m[2]) }),
  ],
  [
    new RegExp(`^rp:(${UUID}):(${ID})$`),
    (m) => ({ type: "reviewParent", txId: m[1] as string, parentId: Number(m[2]) }),
  ],
  [/^rs$/, () => ({ type: "reviewStart" })],
  [new RegExp(`^rb:(${UUID})$`), (m) => ({ type: "reviewBack", txId: m[1] as string })],
  [new RegExp(`^rd:(${UUID})$`), (m) => ({ type: "reviewDismiss", issueId: m[1] as string })],
  [new RegExp(`^rk:(${UUID})$`), (m) => ({ type: "reviewSkip", txId: m[1] as string })],
  [/^bg$/, () => ({ type: "budgetList" })],
  [/^bg:add$/, () => ({ type: "budgetAdd" })],
  [new RegExp(`^bg:e:(${ID})$`), (m) => ({ type: "budgetPick", categoryId: Number(m[1]) })],
  [/^bl$/, () => ({ type: "billList" })],
  [/^bl:add$/, () => ({ type: "billAdd" })],
  [new RegExp(`^bl:e:(${UUID})$`), (m) => ({ type: "billEdit", billId: m[1] as string })],
  [
    new RegExp(`^bl:f:(${UUID}):(${BILL_FIELDS.join("|")})$`),
    (m) => ({ type: "billField", billId: m[1] as string, field: m[2] as BillField }),
  ],
  [new RegExp(`^bl:d:(${UUID})$`), (m) => ({ type: "billRemove", billId: m[1] as string })],
  [new RegExp(`^bl:r:(${UUID})$`), (m) => ({ type: "billRestore", billId: m[1] as string })],
  [new RegExp(`^bl:n:(${NOTICE})$`), (m) => ({ type: "billNotice", days: Number(m[1]) })],
  [/^bl:na$/, () => ({ type: "billNoAmount" })],
  [new RegExp(`^bl:m:(${MONTH})$`), (m) => ({ type: "billMonth", month: Number(m[1]) })],
  [/^bl:md$/, () => ({ type: "billMonthsDone" })],
];

/** Returns the action, or null for anything malformed or unknown. */
export function decode(data: string): Action | null {
  for (const [re, build] of patterns) {
    const m = re.exec(data);
    if (m) return build(m);
  }
  return null;
}
