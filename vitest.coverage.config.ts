import { globSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Critical areas (docs/contracts/packages.md, section 8b): at least 80% of lines and of branches, each area taken
// together. A change that adds one (block, cooldown, authorization, member data) lists it here.
const CRITICAL = [
  // Authorization and its queries, the two-factor check and the record of refusals.
  ["core/src/authorization/*.ts", "db/src/authorization.ts", "db/src/audit.ts"],
  // The web login: the verification page and what it reads and writes.
  ["web/src/*.ts", "db/src/staff-verification.ts"],
  // Block and cooldown, and the services that write grants, rules, switches and settings with their audit rows.
  [
    "core/src/services/*.ts",
    "db/src/member-state.ts",
    "db/src/guild-config.ts",
    "db/src/permission-set.ts",
    "db/src/transaction.ts",
  ],
  // Interaction router.
  [
    "gateway/src/router.ts",
    "gateway/src/targets.ts",
    "gateway/src/input.ts",
    "gateway/src/roles.ts",
  ],
  // Role mirror: member data and server departures.
  [
    "db/src/mirror.ts",
    "db/src/retention.ts",
    "gateway/src/mirror.ts",
    "gateway/src/mirror-payloads.ts",
    "gateway/src/member-sync.ts",
    "gateway/src/limit.ts",
  ],
  // The message log at rest, and what automod keeps.
  [
    "db/src/message-log.ts",
    "db/src/automod-data.ts",
    "modules/src/{message-log,automod}/*.ts",
  ],
  // Message intake: what is dropped, what each stage may read, and the bounds under a flood.
  ["gateway/src/message-*.ts", "core/src/member-windows.ts"],
  // Change alerts: what is announced, and the notices and channel they use.
  ["core/src/alerts/*.ts", "db/src/alerts.ts", "gateway/src/alert-sender.ts"],
  // The screens of /bot that change permissions, modules and alerts.
  ["gateway/src/core-*.ts"],
  // Configuration and secrets.
  ["core/src/config/*.ts", "core/src/secret.ts"],
  // Job data checks.
  [
    "core/src/address.ts",
    "core/src/queues/payload.ts",
    "core/src/queues/declarations.ts",
    "core/src/queues/jobs.ts",
  ],
  // Roles the bot gives without a staff member giving them.
  [
    "domain/src/roles/*.ts",
    "modules/src/roles/*.ts",
    "gateway/src/role-port.ts",
    "gateway/src/member-events.ts",
    "db/src/joining.ts",
  ],
  // Staff text posted for everybody.
  [
    "domain/src/welcome/*.ts",
    "domain/src/channel-post.ts",
    "modules/src/welcome/*.ts",
  ],
  // Member data: export, erase, purge and tombstones, and the filter every erase is built with.
  [
    "core/src/data/*.ts",
    "db/src/member-data.ts",
    "db/src/privacy.ts",
    "db/src/person.ts",
    "db/src/sample.ts",
  ],
  // Punishments, their limits and what is kept of them.
  [
    "domain/src/moderation/*.ts",
    "db/src/moderation.ts",
    "db/src/moderation-data.ts",
    "modules/src/moderation/*.ts",
  ],
  // Migrations.
  [
    "db/src/migrate.ts",
    "db/src/plan.ts",
    "db/src/roles.ts",
    "db/src/jobs-rights.ts",
    "core/src/queues/migrate.ts",
  ],
];

// Vitest passes a threshold whose pattern matches no file: a renamed file would lose its protection in silence.
function areaGlob(patterns: readonly string[]): string {
  const paths = patterns.map((pattern) => `packages/${pattern}`);
  const gone = paths.filter(
    (path) => globSync(path, { cwd: source(".") }).length === 0,
  );
  if (gone.length > 0)
    throw new Error(`critical area without a file: ${gone.join(", ")}`);
  // One path inside braces would be read literally.
  return paths.length === 1 ? String(paths[0]) : `{${paths.join(",")}}`;
}

// The global floor is the measured value: raise it when coverage grows, never lower it.
const FLOOR = {
  lines: 98.3,
  branches: 91.2,
  functions: 95.5,
  statements: 95.5,
};

// Unit and integration tests together, so it needs the throwaway PostgreSQL of vitest.integration.config.ts.
export default defineConfig({
  resolve: {
    // Packages are normally loaded from dist: measured from source instead.
    alias: [
      {
        find: /^@empirecommunity\/bot-contracts$/,
        replacement: source("./packages/contracts/src/index.ts"),
      },
      {
        find: /^@empirecommunity\/bot-core$/,
        replacement: source("./packages/core/src/index.ts"),
      },
      {
        find: /^@empirecommunity\/bot-i18n$/,
        replacement: source("./packages/i18n/src/index.ts"),
      },
      {
        find: /^@empirecommunity\/bot-db$/,
        replacement: source("./packages/db/src/index.ts"),
      },
    ],
  },
  test: {
    include: [
      "packages/{contracts,core,db,domain,gateway,i18n,modules,web}/src/**/*.test.ts",
      "tools/{authorization,configuration,data,message-log,mirror,moderation,roles,web}/*.test.ts",
    ],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      include: [
        "packages/{contracts,core,db,domain,gateway,i18n,web}/src/**/*.ts",
        "packages/modules/src/{automod,message-log,moderation,roles,welcome}/*.ts",
      ],
      exclude: ["**/*.test.ts", "**/*.testkit.ts"],
      reporter: ["text"],
      thresholds: {
        ...FLOOR,
        ...Object.fromEntries(
          CRITICAL.map((area) => [areaGlob(area), { lines: 80, branches: 80 }]),
        ),
      },
    },
  },
});
