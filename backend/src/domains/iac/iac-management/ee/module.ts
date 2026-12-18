import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { IacCloudCredentialStore } from "./data-access/iac-cloud-credential-store";
import { IacProjectSettingsStore } from "./data-access/iac-project-settings-store";
import { IacRunJobStore } from "./data-access/iac-run-job-store";
import { IacRunLogStore } from "./data-access/iac-run-log-store";
import { IacRunStore } from "./data-access/iac-run-store";
import { IacStackStore } from "./data-access/iac-stack-store";
import { IacStateVersionStore } from "./data-access/iac-state-version-store";
import { IacVariableStore } from "./data-access/iac-variable-store";
import { IacVcsConnectionStore } from "./data-access/iac-vcs-connection-store";
import { IacCloudCredentialService, TIacCloudCredentialService } from "./services/cloud-credential/service";
import { TIacStores } from "./services/dependencies";
import { IacExecutorService, TIacExecutorService } from "./services/executor/service";
import { IacGatewayUsageProvider } from "./services/gateway-usage/provider";
import { IacPermissionService, TIacPermissionService } from "./services/permission/service";
import { IacProjectSettingsService, TIacProjectSettingsService } from "./services/project-settings/service";
import { IacRunService, TIacRunService } from "./services/run/service";
import { IacStackService, TIacStackService } from "./services/stack/service";
import { IacStateService, TIacStateService } from "./services/state/service";
import { IacVariableService, TIacVariableService } from "./services/variable/service";
import { IacVcsConnectionService, TIacVcsConnectionService } from "./services/vcs-connection/service";

export { iacBuiltInRoles, iacProjectRoles } from "./models/iac-project-roles";
export { IacRun, IacRunKind, IacRunStatus, IacRunTrigger } from "./models/iac-run";
export { IAC_JOB_LEASE_SECONDS, IacRunJob, IacRunJobStatus, IacRunJobType } from "./models/iac-run-job";
export { IAC_STATE_MAX_BYTES } from "./models/iac-state-document";
export { IAC_PLAN_MAX_BYTES } from "./models/iac-plan-document";
export { IacStateVersion } from "./models/iac-state-version";
export { IacVariable, IacVariableCategory } from "./models/iac-variable";
export { IacVcsConnection, IacVcsProvider } from "./models/iac-vcs-connection";
export type { TIacVcsEvent } from "./models/iac-vcs-connection";
export { IacCloudCredential, IacCloudProvider } from "./models/iac-cloud-credential";
export { IacProjectSettings } from "./models/iac-project-settings";
export { IacEngine, IacStack } from "./models/iac-stack";
export {
  IAC_JOB_TOKEN_HEADER,
  registerIacExecutorRouter,
  registerIacWebhookRouter
} from "./router/iac-executor-router";
export { registerIacRouter } from "./router/iac-router";
export type { TIacIntegrations, TIacRouterServices } from "./router/types";
export type { TIacExecutorScope } from "./services/dependencies";
export type { TIacCloudCredentialService } from "./services/cloud-credential/service";
export type {
  TIacExecutorService,
  TIacJobCloudCredential,
  TIacJobSource,
  TIacJobSpec,
  TIacJobVariable
} from "./services/executor/service";
export type { TIacRunService } from "./services/run/service";
export type { TIacStackOverview, TIacStackService } from "./services/stack/service";
export type { TIacStateService } from "./services/state/service";
export type { TIacVariableService, TIacVariableView } from "./services/variable/service";
export type { TIacVcsConnectionService } from "./services/vcs-connection/service";
export type { TIacProjectSettingsService } from "./services/project-settings/service";

export type TIacManagementDeps = {
  db: TDbClient;
  projectPermissionService: TProjectPermissionService;
  projectsService: Pick<TProjectsService, "listProjectsByIds">;
  kmsDataKeyService: TKmsDataKeyService;
};

export class IacManagementEeModule {
  readonly iacPermissionService: TIacPermissionService;

  readonly iacProjectSettingsService: TIacProjectSettingsService;

  readonly iacStackService: TIacStackService;

  readonly iacVariableService: TIacVariableService;

  readonly iacRunService: TIacRunService;

  readonly iacStateService: TIacStateService;

  readonly iacExecutorService: TIacExecutorService;

  readonly iacVcsConnectionService: TIacVcsConnectionService;

  readonly iacCloudCredentialService: TIacCloudCredentialService;

  // For domains.ts to register on the Gateway usage registry, so a gateway or pool that runs a project's
  // infrastructure lists it and cannot be deleted from under it.
  readonly gatewayUsageProvider: IacGatewayUsageProvider;

  constructor({ db, projectPermissionService, projectsService, kmsDataKeyService }: TIacManagementDeps) {
    const pool = poolStoreConnection(db);
    const projectSettingsStore = new IacProjectSettingsStore(pool);
    const stackStore = new IacStackStore(pool);
    const variableStore = new IacVariableStore(pool);
    const runStore = new IacRunStore(pool);
    const runJobStore = new IacRunJobStore(pool);
    const runLogStore = new IacRunLogStore(pool);
    const stateVersionStore = new IacStateVersionStore(pool);
    const vcsConnectionStore = new IacVcsConnectionStore(pool);
    const cloudCredentialStore = new IacCloudCredentialStore(pool);
    const transactionRunner = new TransactionRunner<TIacStores>(db, (trx, locks) => {
      const connection = singleStoreConnection(trx);
      return {
        projectSettingsStore: new IacProjectSettingsStore(connection),
        stackStore: new IacStackStore(connection),
        variableStore: new IacVariableStore(connection),
        runStore: new IacRunStore(connection),
        runJobStore: new IacRunJobStore(connection),
        runLogStore: new IacRunLogStore(connection),
        stateVersionStore: new IacStateVersionStore(connection),
        vcsConnectionStore: new IacVcsConnectionStore(connection),
        cloudCredentialStore: new IacCloudCredentialStore(connection),
        locks
      };
    });
    const clock = { now: () => new Date() };

    this.iacPermissionService = new IacPermissionService(projectPermissionService);
    this.iacProjectSettingsService = new IacProjectSettingsService(
      projectSettingsStore,
      transactionRunner,
      this.iacPermissionService
    );
    this.iacStackService = new IacStackService(
      stackStore,
      runStore,
      transactionRunner,
      this.iacPermissionService,
      clock
    );
    this.iacVariableService = new IacVariableService(
      variableStore,
      stackStore,
      transactionRunner,
      this.iacPermissionService,
      kmsDataKeyService,
      clock
    );
    this.iacRunService = new IacRunService(
      runStore,
      runJobStore,
      runLogStore,
      stackStore,
      transactionRunner,
      this.iacPermissionService,
      kmsDataKeyService,
      clock
    );
    this.iacStateService = new IacStateService(
      stackStore,
      stateVersionStore,
      variableStore,
      transactionRunner,
      this.iacPermissionService,
      kmsDataKeyService,
      clock
    );
    this.iacExecutorService = new IacExecutorService(
      stackStore,
      runStore,
      runJobStore,
      variableStore,
      stateVersionStore,
      cloudCredentialStore,
      transactionRunner,
      kmsDataKeyService,
      clock
    );
    this.gatewayUsageProvider = new IacGatewayUsageProvider(projectSettingsStore, projectsService);
    this.iacVcsConnectionService = new IacVcsConnectionService(
      vcsConnectionStore,
      stackStore,
      transactionRunner,
      this.iacPermissionService,
      this.iacRunService
    );
    this.iacCloudCredentialService = new IacCloudCredentialService(
      cloudCredentialStore,
      stackStore,
      transactionRunner,
      this.iacPermissionService
    );
  }
}
