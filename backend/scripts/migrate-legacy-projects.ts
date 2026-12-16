/* eslint-disable no-console */
// Runs the legacy (V1/V2) project upgrade once, outside the server, then checks every project it upgraded: each
// upgraded secret, secret version and integration credential is decrypted through the project's KMS key and compared
// with its legacy row.
//
// Meant for a copy of the production database. It builds only what the upgrade needs, so none of the server's other
// jobs (secret syncs, rotations, lease revocations, emails) start against the customer systems the copy still points
// at, and it never connects to Redis, so it doesn't clear the secret cache. On a live instance, upgrades run through
// the server's job (LEGACY_PROJECT_MIGRATION_ENABLED), which does; only a dry run is safe to point at one.
//
// Usage (from backend/), with the database and encryption key env the server runs with (DB_CONNECTION_URI,
// DB_ROOT_CERT, ENCRYPTION_KEY or ROOT_ENCRYPTION_KEY, the HSM_* variables if the instance uses one, AUTH_SECRET,
// and any REDIS_URL, which is never used):
//   npm run migrate:legacy-projects -- --dry-run                  check every project, roll each one back
//   npm run migrate:legacy-projects                               upgrade every project, then verify each
//   npm run migrate:legacy-projects -- --project-id <id>          only that project (repeatable)
//
// It asks for the database name before running. Where there's no terminal, pass --confirm-database <name> instead.
//
// A project with more secrets plus secret versions than one upgrade copies (DEFAULT_MAX_PROJECT_ROWS, 50,000) is
// refused before any of it is read. Upgrade it on its own with --project-id <id> --max-project-rows <n>, and give Node
// the memory for it, about 3 KB a row and more for long values: NODE_OPTIONS=--max-old-space-size=<MB>.
//
// Appends each project's outcome to legacy-project-migration-<timestamp>.jsonl in the current directory as soon as the
// project finishes, so a run that is killed keeps what it did. At the end, or when the run stops early, it writes a
// summary with every outcome to legacy-project-migration-<timestamp>.json. Ctrl-C stops the run after the project in
// progress; a second Ctrl-C stops it at once and rolls that project back. The reports name rows and fields, never
// secret values.

import "dotenv/config";

import fs from "node:fs";
import path from "node:path";

import promptSync from "prompt-sync";

import { initDbConnection } from "@app/db";
import { createIndexConcurrently, withMigrationConnection } from "@app/db/migrations/utils/concurrent-index";
import { TableName } from "@app/db/schemas";
import { startStandaloneKmsCore } from "@app/domains/domains";
import { InstanceConfigCoreModule } from "@app/domains/platform/instance-config-core/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { getDatabaseCredentials, initEnvConfig } from "@app/lib/config/env";
import { initLogger } from "@app/lib/logger";
import { integrationAuthDALFactory } from "@app/services/integration-auth/integration-auth-dal";
import { legacyProjectMigrationDALFactory } from "@app/services/legacy-project-migration/legacy-project-migration-dal";
import { DEFAULT_MAX_PROJECT_ROWS } from "@app/services/legacy-project-migration/legacy-project-migration-fns";
import { legacyProjectMigrationServiceFactory } from "@app/services/legacy-project-migration/legacy-project-migration-service";
import {
  TLegacyProjectMigrationCandidate,
  TLegacyProjectMigrationResult,
  TLegacyProjectVerificationResult
} from "@app/services/legacy-project-migration/legacy-project-migration-types";
import { projectBotDALFactory } from "@app/services/project-bot/project-bot-dal";
import { projectDALFactory } from "@app/services/project/project-dal";
import { secretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { secretTagDALFactory } from "@app/services/secret-tag/secret-tag-dal";
import { secretV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-v2-bridge-dal";
import { secretVersionV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-version-dal";
import { secretVersionV2TagBridgeDALFactory } from "@app/services/secret-v2-bridge/secret-version-tag-dal";

const BATCH_SIZE = 50;

// The upgrade reads a project's secret versions and tags by these columns, several times per project and once while
// it holds the project's locks. Without an index each read is a sequential scan of the whole table. No migration
// adds them, so they are built here.
const LEGACY_READ_INDEXES = [
  { table: TableName.SecretVersion, column: "folderId", name: "idx_secret_versions_folder_id" },
  { table: TableName.JnSecretTag, column: "secretsId", name: "idx_secret_tag_junction_secrets_id" },
  {
    table: TableName.SecretVersionTag,
    column: "secret_versionsId",
    name: "idx_secret_version_tag_junction_secret_versions_id"
  }
];

type TErrorSummary = { name: string; message: string; cause?: string };

type TProjectOutcome = {
  projectId: string;
  orgId: string;
  fromVersion: number;
  // The upgrade alone, without the check: how long the project kept its folders locked, at most.
  durationMs?: number;
  result?: TLegacyProjectMigrationResult;
  verification?: TLegacyProjectVerificationResult;
  error?: TErrorSummary;
  verificationError?: TErrorSummary;
};

const parseArgs = (argv: string[]) => {
  const projectIds: string[] = [];
  let dryRun = false;
  let confirmedDatabase: string | undefined;
  let maxProjectRows = DEFAULT_MAX_PROJECT_ROWS;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--project-id") {
      const projectId = argv[i + 1];
      if (!projectId) throw new Error("--project-id needs a project ID after it");
      projectIds.push(projectId);
      i += 1;
    } else if (arg === "--confirm-database") {
      confirmedDatabase = argv[i + 1];
      if (!confirmedDatabase) throw new Error("--confirm-database needs the database name after it");
      i += 1;
    } else if (arg === "--max-project-rows") {
      maxProjectRows = Number(argv[i + 1]);
      if (!Number.isInteger(maxProjectRows) || maxProjectRows < 1) {
        throw new Error("--max-project-rows needs a whole number above 0 after it");
      }
      i += 1;
    } else {
      throw new Error(
        `Unknown argument '${arg}'. Use --dry-run, --project-id <id>, --max-project-rows <n> and --confirm-database <name>.`
      );
    }
  }
  return { dryRun, projectIds, confirmedDatabase, maxProjectRows };
};

const summarizeError = (error: unknown): TErrorSummary => {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  // DatabaseError and friends keep the driver's error here, which says which query failed.
  const inner = (error as { error?: unknown }).error;
  return {
    name: error.name,
    message: error.message,
    cause: inner instanceof Error ? inner.message : undefined
  };
};

// Typing the database name is the check that the script points where the operator thinks it does.
const confirmTarget = (dbConnectionUri: string, dryRun: boolean, confirmedDatabase?: string) => {
  let host = "unknown host";
  let dbName = "";
  try {
    const url = new URL(dbConnectionUri);
    host = url.hostname;
    dbName = url.pathname.replace(/^\//, "");
  } catch {
    throw new Error("DB_CONNECTION_URI is not a parseable postgres:// URI");
  }

  console.log(`Database: ${dbName} on ${host}`);
  console.log(
    dryRun
      ? "Mode: dry run. Every project is checked and rolled back."
      : "Mode: upgrade. Every project the server can decrypt is moved to V3 and verified."
  );
  const answer = confirmedDatabase ?? promptSync({ sigint: true })("Type the database name to continue: ");
  if (answer !== dbName) throw new Error("The database name didn't match. Nothing was run.");
};

// A dry run may point at a live instance and must change nothing there, so it only reports what is missing.
const ensureLegacyReadIndexes = async (db: ReturnType<typeof initDbConnection>, dryRun: boolean) => {
  const existing = await db("pg_indexes")
    .whereIn(
      "indexname",
      LEGACY_READ_INDEXES.map(({ name }) => name)
    )
    .select<{ indexname: string }[]>("indexname");
  const existingNames = new Set(existing.map(({ indexname }) => indexname));
  const missing = LEGACY_READ_INDEXES.filter(({ name }) => !existingNames.has(name));
  if (!missing.length) return;

  if (dryRun) {
    console.log(
      `Missing indexes: ${missing.map(({ name }) => name).join(", ")}. Every project will scan those tables in full, so this run will be slow. An upgrade run builds them.`
    );
    return;
  }

  await withMigrationConnection(db, async (raw) => {
    for (const { table, column, name } of missing) {
      console.log(`Building index ${name}...`);
      // eslint-disable-next-line no-await-in-loop
      await createIndexConcurrently(raw, name, `ON "${table}" ("${column}")`);
    }
  });
};

const main = async () => {
  const { dryRun, projectIds, confirmedDatabase, maxProjectRows } = parseArgs(process.argv.slice(2));

  const logger = initLogger();
  const { dbConnectionUri, dbRootCert } = getDatabaseCredentials(logger);
  confirmTarget(dbConnectionUri, dryRun, confirmedDatabase);

  const db = initDbConnection({ dbConnectionUri, dbRootCert, pool: { min: 0, max: 5 } });
  try {
    await ensureLegacyReadIndexes(db, dryRun);

    const envConfig = await initEnvConfig(() => InstanceConfigCoreModule.readFipsSetting(db), logger);
    const { kmsDataKeyService } = await startStandaloneKmsCore({ db, envConfig, withRotationState: true });

    // Only cache invalidation reads the key store, and the service's call to it is replaced below.
    const secretV2BridgeDAL = secretV2BridgeDALFactory({ db, keyStore: {} as TKeyStoreFactory });
    const legacyProjectMigrationDAL = legacyProjectMigrationDALFactory(db);
    const legacyProjectMigrationService = legacyProjectMigrationServiceFactory({
      legacyProjectMigrationDAL,
      projectDAL: projectDALFactory(db),
      projectBotDAL: projectBotDALFactory(db),
      folderDAL: secretFolderDALFactory(db),
      secretV2BridgeDAL: { ...secretV2BridgeDAL, invalidateSecretCacheByProjectId: async () => {} },
      secretVersionV2BridgeDAL: secretVersionV2BridgeDALFactory(db),
      secretTagDAL: secretTagDALFactory(db),
      secretVersionTagV2BridgeDAL: secretVersionV2TagBridgeDALFactory(db),
      integrationAuthDAL: integrationAuthDALFactory(db),
      kmsDataKeyService
    });

    const runProject = async (candidate: TLegacyProjectMigrationCandidate): Promise<TProjectOutcome> => {
      const outcome: TProjectOutcome = {
        projectId: candidate.id,
        orgId: candidate.orgId,
        fromVersion: candidate.version
      };
      const projectStartedAt = Date.now();
      try {
        outcome.result = await legacyProjectMigrationService.migrateProject({
          projectId: candidate.id,
          dryRun,
          maxProjectRows
        });
      } catch (error) {
        outcome.error = summarizeError(error);
        return outcome;
      } finally {
        outcome.durationMs = Date.now() - projectStartedAt;
      }
      if (dryRun) return outcome;

      try {
        outcome.verification = await legacyProjectMigrationService.verifyMigratedProject(candidate.id);
      } catch (error) {
        outcome.verificationError = summarizeError(error);
      }
      return outcome;
    };

    // Projects with no secrets first, as the server's job does: they move without a key.
    const candidateBatches = async function* () {
      if (projectIds.length) {
        const projects = await Promise.all(projectIds.map((id) => legacyProjectMigrationDAL.findProject(id)));
        yield projectIds.map((id, i) => ({
          id,
          orgId: projects[i]?.orgId ?? "",
          version: projects[i]?.version ?? 0
        }));
        return;
      }
      for (const hasSecrets of [false, true]) {
        let afterId: string | undefined;
        for (;;) {
          // eslint-disable-next-line no-await-in-loop
          const batch = await legacyProjectMigrationDAL.findAutoMigrationCandidates({
            hasSecrets,
            afterId,
            limit: BATCH_SIZE
          });
          if (batch.length) yield batch;
          if (batch.length < BATCH_SIZE) break;
          afterId = batch[batch.length - 1].id;
        }
      }
    };

    const startedAt = Date.now();
    const reportName = `legacy-project-migration-${new Date(startedAt).toISOString().replace(/[:.]/g, "-")}`;
    const progressPath = path.resolve(`${reportName}.jsonl`);
    const reportPath = path.resolve(`${reportName}.json`);
    console.log(`Each project's outcome is appended to ${progressPath} as it finishes.`);

    let stopSignal: NodeJS.Signals | undefined;
    const requestStop = (signal: NodeJS.Signals) => {
      if (stopSignal) process.exit(130);
      stopSignal = signal;
      console.log(`${signal} received: stopping after the project in progress. Send it again to stop now.`);
    };
    process.on("SIGINT", requestStop);
    process.on("SIGTERM", requestStop);

    const outcomes: TProjectOutcome[] = [];
    let stoppedEarly: TErrorSummary | undefined;
    try {
      for await (const batch of candidateBatches()) {
        for (const candidate of batch) {
          if (stopSignal) {
            stoppedEarly = { name: "Stopped", message: `Stopped by ${stopSignal} before every project was processed` };
            break;
          }
          // One project at a time, as the server's job runs them: each holds its folders locked while it writes.
          // eslint-disable-next-line no-await-in-loop
          const outcome = await runProject(candidate);
          outcomes.push(outcome);
          fs.appendFileSync(progressPath, `${JSON.stringify(outcome)}\n`);

          let status = dryRun ? "dry run passed" : "upgraded";
          if (outcome.error) status = `FAILED: ${outcome.error.message}`;
          else if (outcome.verificationError) status = `upgraded, CHECK FAILED: ${outcome.verificationError.message}`;
          else if (outcome.verification?.problems.length) {
            status = `upgraded, CHECK FOUND ${outcome.verification.problems.length} PROBLEM(S)`;
          }
          console.log(`[${outcomes.length}] ${candidate.id}: ${status} (${outcome.durationMs}ms)`);
        }
        if (stoppedEarly) break;
      }
    } catch (error) {
      stoppedEarly = summarizeError(error);
      throw error;
    } finally {
      const failed = outcomes.filter((o) => o.error);
      const failedCheck = outcomes.filter((o) => o.verificationError || o.verification?.problems.length);
      const report = {
        database: new URL(dbConnectionUri).pathname.replace(/^\//, ""),
        dryRun,
        maxProjectRows,
        startedAt: new Date(startedAt).toISOString(),
        durationSeconds: Math.round((Date.now() - startedAt) / 1000),
        stoppedEarly,
        projects: outcomes.length,
        succeeded: outcomes.length - failed.length,
        failed: failed.length,
        failedCheck: failedCheck.length,
        outcomes
      };
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

      console.log("");
      if (stoppedEarly) console.log(`STOPPED EARLY: ${stoppedEarly.message}`);
      console.log(`Projects: ${report.projects}, ${dryRun ? "passed" : "upgraded"}: ${report.succeeded}`);
      console.log(`Failed: ${report.failed}${dryRun ? "" : `, upgraded but failed the check: ${report.failedCheck}`}`);
      console.log(`Took ${report.durationSeconds}s. Report: ${reportPath}`);
    }
  } finally {
    await db.destroy();
  }
};

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
