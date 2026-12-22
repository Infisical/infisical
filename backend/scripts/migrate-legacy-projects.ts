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
// A project with more secrets, secret versions and folders than one upgrade handles (DEFAULT_MAX_PROJECT_ROWS,
// 50,000), or more encrypted secret data than it loads at once (DEFAULT_MAX_PROJECT_BYTES, 64 MB), is refused before
// any of it is read. Upgrade it on its own with --project-id <id> and a higher --max-project-rows <n> or
// --max-project-bytes <n>, and give Node the memory for it, about four times the project's encrypted data:
// NODE_OPTIONS=--max-old-space-size=<MB>.
//
// A project whose key is on an external KMS (AWS or GCP) is skipped and listed in the reports, because upgrading it
// calls the customer's KMS with their stored credentials from wherever the script runs. Pass --include-external-kms
// to upgrade those too.
//
// Appends each project's outcome to legacy-project-migration-<timestamp>.jsonl in the current directory as soon as the
// project finishes, so a run that is killed keeps what it did. At the end, or when the run stops early, it writes a
// summary with every outcome to legacy-project-migration-<timestamp>.json. Ctrl-C stops the run after the project in
// progress; a second Ctrl-C stops it at once and rolls that project back. The reports name rows and fields, never
// secret values. It exits with 1 when a project failed or failed the check, or the run stopped early.

import "dotenv/config";

import fs from "node:fs";
import path from "node:path";

import promptSync from "prompt-sync";

import { initDbConnection } from "@app/db";
import { startStandaloneKmsCore } from "@app/domains/domains";
import { InstanceConfigCoreModule } from "@app/domains/platform/instance-config-core/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { getDatabaseCredentials, initEnvConfig } from "@app/lib/config/env";
import { initLogger } from "@app/lib/logger";
import { folderCheckpointResourcesDALFactory } from "@app/services/folder-checkpoint-resources/folder-checkpoint-resources-dal";
import { folderCheckpointDALFactory } from "@app/services/folder-checkpoint/folder-checkpoint-dal";
import { folderCommitChangesDALFactory } from "@app/services/folder-commit-changes/folder-commit-changes-dal";
import { folderCommitDALFactory } from "@app/services/folder-commit/folder-commit-dal";
import { folderCommitServiceFactory } from "@app/services/folder-commit/folder-commit-service";
import { folderTreeCheckpointResourcesDALFactory } from "@app/services/folder-tree-checkpoint-resources/folder-tree-checkpoint-resources-dal";
import { folderTreeCheckpointDALFactory } from "@app/services/folder-tree-checkpoint/folder-tree-checkpoint-dal";
import { integrationAuthDALFactory } from "@app/services/integration-auth/integration-auth-dal";
import {
  legacyProjectMigrationDALFactory,
  TLegacyProjectMigrationDALFactory
} from "@app/services/legacy-project-migration/legacy-project-migration-dal";
import {
  DEFAULT_MAX_PROJECT_BYTES,
  DEFAULT_MAX_PROJECT_ROWS
} from "@app/services/legacy-project-migration/legacy-project-migration-fns";
import { legacyProjectMigrationServiceFactory } from "@app/services/legacy-project-migration/legacy-project-migration-service";
import {
  TLegacyProjectMigrationCandidate,
  TLegacyProjectMigrationResult,
  TLegacyProjectVerificationResult
} from "@app/services/legacy-project-migration/legacy-project-migration-types";
import { projectBotDALFactory } from "@app/services/project-bot/project-bot-dal";
import { projectDALFactory } from "@app/services/project/project-dal";
import { resourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import { secretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { secretFolderVersionDALFactory } from "@app/services/secret-folder/secret-folder-version-dal";
import { secretTagDALFactory } from "@app/services/secret-tag/secret-tag-dal";
import { secretV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-v2-bridge-dal";
import { secretVersionV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-version-dal";
import { secretVersionV2TagBridgeDALFactory } from "@app/services/secret-v2-bridge/secret-version-tag-dal";
import { userDALFactory } from "@app/services/user/user-dal";

const BATCH_SIZE = 50;

type TErrorSummary = { name: string; message: string; cause?: string };

type TProjectOutcome = {
  projectId: string;
  orgId: string;
  fromVersion: number;
  // The upgrade alone, without the check: how long the project kept its folders locked, at most.
  durationMs?: number;
  skipped?: string;
  result?: TLegacyProjectMigrationResult;
  verification?: TLegacyProjectVerificationResult;
  error?: TErrorSummary;
  verificationError?: TErrorSummary;
};

const parseArgs = (argv: string[]) => {
  const projectIds: string[] = [];
  let dryRun = false;
  let includeExternalKms = false;
  let confirmedDatabase: string | undefined;
  let maxProjectRows = DEFAULT_MAX_PROJECT_ROWS;
  let maxProjectBytes = DEFAULT_MAX_PROJECT_BYTES;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--include-external-kms") {
      includeExternalKms = true;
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
    } else if (arg === "--max-project-bytes") {
      maxProjectBytes = Number(argv[i + 1]);
      if (!Number.isInteger(maxProjectBytes) || maxProjectBytes < 1) {
        throw new Error("--max-project-bytes needs a whole number above 0 after it");
      }
      i += 1;
    } else {
      throw new Error(
        `Unknown argument '${arg}'. Use --dry-run, --project-id <id>, --max-project-rows <n>, --max-project-bytes <n>, --include-external-kms and --confirm-database <name>.`
      );
    }
  }
  return { dryRun, includeExternalKms, projectIds, confirmedDatabase, maxProjectRows, maxProjectBytes };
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
const ensureLegacyReadIndexes = async (
  legacyProjectMigrationDAL: TLegacyProjectMigrationDALFactory,
  dryRun: boolean
) => {
  const missing = await legacyProjectMigrationDAL.findMissingReadIndexes();
  if (!missing.length) return;

  if (dryRun) {
    console.log(
      `Missing indexes: ${missing.join(", ")}. Every project will scan those tables in full, so this run will be slow. An upgrade run builds them.`
    );
    return;
  }

  console.log(`Building indexes ${missing.join(", ")}...`);
  await legacyProjectMigrationDAL.buildReadIndexes(missing);
};

const main = async () => {
  const { dryRun, includeExternalKms, projectIds, confirmedDatabase, maxProjectRows, maxProjectBytes } = parseArgs(
    process.argv.slice(2)
  );

  const logger = initLogger();
  const { dbConnectionUri, dbRootCert } = getDatabaseCredentials(logger);
  confirmTarget(dbConnectionUri, dryRun, confirmedDatabase);

  const db = initDbConnection({ dbConnectionUri, dbRootCert, pool: { min: 0, max: 5 } });
  let exitCode = 0;
  try {
    const legacyProjectMigrationDAL = legacyProjectMigrationDALFactory(db);
    await ensureLegacyReadIndexes(legacyProjectMigrationDAL, dryRun);

    const envConfig = await initEnvConfig(() => InstanceConfigCoreModule.readFipsSetting(db), logger);
    const { kmsDataKeyService, kmsKeyService } = await startStandaloneKmsCore({
      db,
      envConfig,
      withRotationState: true
    });

    // Only cache invalidation reads the key store, and the service's call to it is replaced below.
    const secretV2BridgeDAL = secretV2BridgeDALFactory({ db, keyStore: {} as TKeyStoreFactory });
    const projectDAL = projectDALFactory(db);
    const folderDAL = secretFolderDALFactory(db);
    const secretVersionV2BridgeDAL = secretVersionV2BridgeDALFactory(db);
    const secretTagDAL = secretTagDALFactory(db);
    // The upgrade only records commits and checkpoints, as the platform. Permission checks, events, the license and
    // the tree checkpoint queue are used by reads, rollbacks and the server, and the identity lookup only by commits a
    // machine identity makes, none of which run here.
    const folderCommitService = folderCommitServiceFactory({
      folderCommitDAL: folderCommitDALFactory(db),
      folderCommitChangesDAL: folderCommitChangesDALFactory(db),
      folderCheckpointDAL: folderCheckpointDALFactory(db),
      folderCheckpointResourcesDAL: folderCheckpointResourcesDALFactory(db),
      folderTreeCheckpointDAL: folderTreeCheckpointDALFactory(db),
      folderTreeCheckpointResourcesDAL: folderTreeCheckpointResourcesDALFactory(db),
      userDAL: userDALFactory(db),
      machineIdentityService: {} as never,
      folderDAL,
      folderVersionDAL: secretFolderVersionDALFactory(db),
      secretVersionV2BridgeDAL,
      secretV2BridgeDAL,
      projectDAL,
      secretTagDAL,
      resourceMetadataDAL: resourceMetadataDALFactory(db),
      kmsDataKeyService,
      secretsPermissionService: {} as never,
      eventEmitter: {} as never,
      licenseService: {} as never
    });
    const legacyProjectMigrationService = legacyProjectMigrationServiceFactory({
      legacyProjectMigrationDAL,
      projectDAL,
      projectBotDAL: projectBotDALFactory(db),
      folderDAL,
      secretV2BridgeDAL: { ...secretV2BridgeDAL, invalidateSecretCacheByProjectId: async () => {} },
      secretVersionV2BridgeDAL,
      secretTagDAL,
      secretVersionTagV2BridgeDAL: secretVersionV2TagBridgeDALFactory(db),
      integrationAuthDAL: integrationAuthDALFactory(db),
      folderCommitService,
      kmsDataKeyService
    });

    // Only the project's own key can be external: the org key it also loads seals the external KMS credentials, so
    // it is always internal.
    const isOnExternalKms = async (projectId: string) => {
      const project = await legacyProjectMigrationDAL.findProject(projectId);
      if (!project?.kmsSecretManagerKeyId) return false;
      const projectKey = await kmsKeyService.findKeyById(project.kmsSecretManagerKeyId);
      return Boolean(projectKey?.isExternal);
    };

    const runProject = async (candidate: TLegacyProjectMigrationCandidate): Promise<TProjectOutcome> => {
      const outcome: TProjectOutcome = {
        projectId: candidate.id,
        orgId: candidate.orgId,
        fromVersion: candidate.version
      };
      const projectStartedAt = Date.now();
      try {
        if (!includeExternalKms && (await isOnExternalKms(candidate.id))) {
          outcome.skipped = "Its key is on an external KMS. Run with --include-external-kms to upgrade it.";
          return outcome;
        }
        outcome.result = await legacyProjectMigrationService.migrateProject({
          projectId: candidate.id,
          dryRun,
          maxProjectRows,
          maxProjectBytes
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
          if (outcome.skipped) status = `skipped: ${outcome.skipped}`;
          else if (outcome.error) status = `FAILED: ${outcome.error.message}`;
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
      const skipped = outcomes.filter((o) => o.skipped);
      const report = {
        database: new URL(dbConnectionUri).pathname.replace(/^\//, ""),
        dryRun,
        maxProjectRows,
        maxProjectBytes,
        includeExternalKms,
        startedAt: new Date(startedAt).toISOString(),
        durationSeconds: Math.round((Date.now() - startedAt) / 1000),
        stoppedEarly,
        projects: outcomes.length,
        succeeded: outcomes.length - failed.length - skipped.length,
        skipped: skipped.length,
        failed: failed.length,
        failedCheck: failedCheck.length,
        outcomes
      };
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
      if (stoppedEarly || failed.length || failedCheck.length) exitCode = 1;

      console.log("");
      if (stoppedEarly) console.log(`STOPPED EARLY: ${stoppedEarly.message}`);
      console.log(
        `Projects: ${report.projects}, ${dryRun ? "passed" : "upgraded"}: ${report.succeeded}, skipped (external KMS): ${report.skipped}`
      );
      console.log(`Failed: ${report.failed}${dryRun ? "" : `, upgraded but failed the check: ${report.failedCheck}`}`);
      console.log(`Took ${report.durationSeconds}s. Report: ${reportPath}`);
    }
  } finally {
    await db.destroy();
  }
  return exitCode;
};

main()
  .then((exitCode) => process.exit(exitCode))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
