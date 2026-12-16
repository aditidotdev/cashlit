import { z } from "zod";

export const categoriseSchema = z.strictObject({
  payee_memory: z
    .strictObject({
      look_back: z.number().int().min(1).max(50),
      sure_after: z.number().int().min(1).max(50),
    })
    .refine((m) => m.sure_after <= m.look_back, {
      path: ["sure_after"],
      message: "must not exceed look_back",
    }),
});

export type CategoriseConfig = z.infer<typeof categoriseSchema>;
