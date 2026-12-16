import { TLegacyProjectMigrationServiceFactory } from "@app/services/legacy-project-migration/legacy-project-migration-service";

// Reached through a path the alias does not match, so this resolves to the real module.
import * as RealLegacyProjectMigrationQueue from "../../src/services/legacy-project-migration/legacy-project-migration-queue";

type TDeps = Parameters<typeof RealLegacyProjectMigrationQueue.legacyProjectMigrationQueueFactory>[0];

// Wraps the real legacy project migration job so a spec can run it on demand instead of waiting for the cron.
// Wired up by test.alias in vitest.e2e.config.mts; nothing under src/ references this file.
//
// The job is real: the handle below calls the same migration service and candidate query the sweep does, wired
// with the server's own dependencies. Only the trigger changes.
//
// The handle hangs off globalThis for the reason given in aws-iam-user-secret-rotation-fns.ts: the server and a
// spec reach this module by different specifiers and get separate copies of it.
const globalScope = globalThis as typeof globalThis & {
  infisicalLegacyProjectMigration?: {
    legacyProjectMigrationService: TLegacyProjectMigrationServiceFactory;
    legacyProjectMigrationDAL: TDeps["legacyProjectMigrationDAL"];
  };
};

export const legacyProjectMigrationQueueFactory: typeof RealLegacyProjectMigrationQueue.legacyProjectMigrationQueueFactory =
  (deps) => {
    // A spec that boots and closes a second server of its own must not take the handle from the shared one.
    globalScope.infisicalLegacyProjectMigration ??= {
      // The server hands the job the whole service; the job's type only names the call the sweep makes.
      legacyProjectMigrationService: deps.legacyProjectMigrationService as TLegacyProjectMigrationServiceFactory,
      legacyProjectMigrationDAL: deps.legacyProjectMigrationDAL
    };
    return RealLegacyProjectMigrationQueue.legacyProjectMigrationQueueFactory(deps);
  };

const handle = () => {
  const wired = globalScope.infisicalLegacyProjectMigration;
  if (!wired) throw new Error("The test server has not wired the legacy project migration job yet");
  return wired;
};

export const legacyProjectMigrationJob = {
  migrateProject: (...args: Parameters<TLegacyProjectMigrationServiceFactory["migrateProject"]>) =>
    handle().legacyProjectMigrationService.migrateProject(...args),
  verifyMigratedProject: (...args: Parameters<TLegacyProjectMigrationServiceFactory["verifyMigratedProject"]>) =>
    handle().legacyProjectMigrationService.verifyMigratedProject(...args),
  findAutoMigrationCandidates: (
    ...args: Parameters<TDeps["legacyProjectMigrationDAL"]["findAutoMigrationCandidates"]>
  ) => handle().legacyProjectMigrationDAL.findAutoMigrationCandidates(...args),
  findMissingReadIndexes: () => handle().legacyProjectMigrationDAL.findMissingReadIndexes(),
  buildReadIndexes: (...args: Parameters<TDeps["legacyProjectMigrationDAL"]["buildReadIndexes"]>) =>
    handle().legacyProjectMigrationDAL.buildReadIndexes(...args)
};
