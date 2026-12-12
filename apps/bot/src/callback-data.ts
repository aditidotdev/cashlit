/**
 * Inline-button payloads. Telegram limits callback_data to 64 bytes, so each
 * action is a short prefix plus a transaction uuid and small numeric ids.
 * Decoding is strict: anything that doesn't match exactly is ignored.
 */

export const EDIT_FIELDS = ["amount", "note", "date", "dir", "method"] as const;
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
  | { type: "setMethod"; txId: string; method: string };

/** Buttons of the /export and /delete_all flows. */
export type BulkAction =
  | { type: "exportSend" }
  | { type: "exportChange" }
  | { type: "exportCancel" }
  | { type: "deleteAllYes" }
  | { type: "deleteAllNo" }
  | { type: "deleteAllUndo"; batchId: string };

export type Action = TxAction | BulkAction;

export const isBulk = (a: Action): a is BulkAction => !("txId" in a);

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ID = "[1-9][0-9]{0,4}";
const METHOD = "[a-z][a-z0-9_]{0,19}";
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
  [/^ex:send$/, () => ({ type: "exportSend" })],
  [/^ex:change$/, () => ({ type: "exportChange" })],
  [/^ex:cancel$/, () => ({ type: "exportCancel" })],
  [/^da:yes$/, () => ({ type: "deleteAllYes" })],
  [/^da:no$/, () => ({ type: "deleteAllNo" })],
  [new RegExp(`^da:undo:(${UUID})$`), (m) => ({ type: "deleteAllUndo", batchId: m[1] as string })],
];

/** Returns the action, or null for anything malformed or unknown. */
export function decode(data: string): Action | null {
  for (const [re, build] of patterns) {
    const m = re.exec(data);
    if (m) return build(m);
  }
  return null;
}
