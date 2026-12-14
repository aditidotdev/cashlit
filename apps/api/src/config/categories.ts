import { z } from "zod";
import { firstDuplicate, slug } from "./schemas";

const name = z.string().trim().min(1).max(40);
const emoji = z.string().min(1).max(16);

const childSchema = z.strictObject({ slug, name, emoji });

const topSchema = z.strictObject({
  slug,
  name,
  emoji,
  kind: z.enum(["expense", "income", "transfer"]),
  children: z.array(childSchema).default([]),
});

export const categoriesSchema = z
  .strictObject({
    categories: z.array(topSchema).min(1),
    /** Removed slug → the category its saved entries move to (D-038). */
    moved: z.record(slug, slug).default({}),
  })
  .superRefine((cfg, ctx) => {
    const all = cfg.categories.flatMap((c) => [c.slug, ...c.children.map((ch) => ch.slug)]);
    const dup = firstDuplicate(all);
    if (dup)
      ctx.addIssue({ code: "custom", path: ["categories"], message: `duplicate slug "${dup}"` });
    const inTree = new Set(all);
    for (const [from, to] of Object.entries(cfg.moved)) {
      const message = inTree.has(from)
        ? `"${from}" is still a category`
        : inTree.has(to)
          ? null
          : `unknown category "${to}"`;
      if (message) ctx.addIssue({ code: "custom", path: ["moved", from], message });
    }
    for (const kind of ["expense", "income"] as const) {
      if (!cfg.categories.some((c) => c.kind === kind)) {
        ctx.addIssue({
          code: "custom",
          path: ["categories"],
          message: `needs at least one ${kind} category`,
        });
      }
    }
  });

export type CategoriesConfig = z.infer<typeof categoriesSchema>;
export type CategoryKind = "expense" | "income" | "transfer";

/** Expense is for money out, income for money in, a transfer for both. */
export function kindFits(kind: string, direction: "debit" | "credit"): boolean {
  return kind === "transfer" || kind === (direction === "debit" ? "expense" : "income");
}

/** One row per category, parents first, in config order. Used for the DB sync. */
export interface FlatCategory {
  slug: string;
  name: string;
  emoji: string;
  kind: CategoryKind;
  parentSlug: string | null;
}

export function flattenCategories(cfg: CategoriesConfig): FlatCategory[] {
  const parents = cfg.categories.map((c) => ({
    slug: c.slug,
    name: c.name,
    emoji: c.emoji,
    kind: c.kind,
    parentSlug: null,
  }));
  const children = cfg.categories.flatMap((c) =>
    c.children.map((ch) => ({ ...ch, kind: c.kind, parentSlug: c.slug })),
  );
  return [...parents, ...children];
}
