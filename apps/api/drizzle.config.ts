import { defineConfig } from "drizzle-kit";

// Only used for `npm run db:generate` (creating SQL migrations from the schema).
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
