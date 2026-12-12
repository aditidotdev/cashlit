import { z } from "zod";
import { firstDuplicate, slug } from "./schemas";

const name = z.string().trim().min(1).max(40);
const emoji = z.string().min(1).max(16);

const childSchema = z.strictObject({ slug, name, emoji });

const topSchema = z.strictObject({
  slug,
  name,
  emoji,
  kind: z.enum(["expense", "income"]),
  children: z.array(childSchema).default([]),
});

export const categoriesSchema = z
  .strictObject({ categories: z.array(topSchema).min(1) })
  .superRefine((cfg, ctx) => {
    const all = cfg.categories.flatMap((c) => [c.slug, ...c.children.map((ch) => ch.slug)]);
    const dup = firstDuplicate(all);
    if (dup)
      ctx.addIssue({ code: "custom", path: ["categories"], message: `duplicate slug "${dup}"` });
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
export type CategoryKind = "expense" | "income";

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
