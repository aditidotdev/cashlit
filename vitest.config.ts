import { defineConfig } from "vitest/config";

const integration = "apps/*/test/**/*.integration.test.ts";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["apps/*/test/**/*.test.ts", "packages/*/test/**/*.test.ts"],
          exclude: [integration],
          environment: "node",
        },
      },
      {
        // These share one Postgres test database, so their files run one at a time.
        test: {
          name: "integration",
          include: [integration],
          environment: "node",
          fileParallelism: false,
        },
      },
    ],
  },
});
