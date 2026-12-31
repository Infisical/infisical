import { randomUUID } from "node:crypto";

import { AccessScope, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { FakeActorAuditConfig } from "@app/domains/lib/actor-context/testing/fake-actor-audit-config";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { FakeAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/testing/fake-audit-log-recorder-service";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeProjectPermissionService } from "@app/domains/platform/projects/ce/testing/fake-project-permission-service";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { platformPrincipal, type TPrincipal, userPrincipal } from "@app/lib/auth/principal";

import { DataSourceMutexCache } from "../data-access/data-source-mutex-cache";
import { FullScanLeaseCache } from "../data-access/full-scan-lease-cache";
import { SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP } from "../models/secret-scanning-connection-map";
import { SecretScanningDataSource } from "../models/secret-scanning-enums";
import type { TSecretScanningLegacyPorts } from "../services/dependencies";
import { DataSourceAccess } from "../services/helpers/data-source-access";
import { LegacyPorts } from "../services/helpers/legacy-ports";
import { ScanAuditRecorder } from "../services/helpers/scan-audit";
import { ScanOutcome } from "../services/helpers/scan-outcome";
import { ScanQueue } from "../services/helpers/scan-queue";
import type { TNotificationJob } from "../services/helpers/scan-queue-types";
import { ScanScheduler } from "../services/helpers/scan-scheduler";
import { WebhookCredentialCipher } from "../services/helpers/webhook-credential-cipher";
import { SecretScanningPermissionService } from "../services/permission/service";
import { FakeConnectionAccessService, type TFakeConnection } from "./fake-connection-access-service";
import { FakeGitHubChecksClient } from "./fake-github-checks-client";
import { FakeScanProviderClient } from "./fake-scan-provider-client";
import { FakeScannerClient } from "./fake-scanner-client";
import { buildInMemorySecretScanningStores } from "./in-memory-secret-scanning-stores";
import { buildScenario, inMemoryRowSeeder } from "./secret-scanning-stores-fixture";

export const SITE_URL = "https://app.infisical.test";

const RADAR_APP_ID = "1001";

// Everything a Secret Scanning service is built from: in-memory stores, the domain's own helpers, real project
// permissions (so roles decide), and fakes of the providers, the scanner and the other domains. One org with one
// project; `seed` adds rows to it, and `addProject` makes more. Every org's plan has Secret Scanning.
export const buildSecretScanning = () => {
  const { state, transactionRunner, ...stores } = buildInMemorySecretScanningStores();
  const accessControl = buildAccessControl();
  const projectsService = new FakeProjectsService();
  const licenseService = new FakeLicenseService();
  const { kmsDataKeyService } = new FakeKmsCore();
  const instanceConfigService = new FakeInstanceConfigService({
    env: { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID: RADAR_APP_ID }
  });
  const connectionAccessService = new FakeConnectionAccessService();
  const alertLifecycleService = new FakeAlertLifecycleService();
  const eventEmitterService = new FakeEventEmitterService();
  const auditLogRecorderService = new FakeAuditLogRecorderService();
  const queue = new FakeQueue();
  const keyStore = new InMemoryKeyStore();
  const scannerClient = new FakeScannerClient();
  const gitHubChecksClient = new FakeGitHubChecksClient();
  const providerClients = {
    [SecretScanningDataSource.GitHub]: new FakeScanProviderClient(SecretScanningDataSource.GitHub),
    [SecretScanningDataSource.GitLab]: new FakeScanProviderClient(SecretScanningDataSource.GitLab),
    [SecretScanningDataSource.Bitbucket]: new FakeScanProviderClient(SecretScanningDataSource.Bitbucket)
  };

  const actorIn = (principal: TPrincipal, orgId: string): TActorContext => ({
    audit: new FakeActorAuditConfig(),
    principal,
    org: {
      id: orgId,
      name: "org",
      rootOrgId: orgId,
      parentOrgId: orgId,
      shouldUseNewPrivilegeSystem: true,
      ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
    }
  });

  const notifications: TNotificationJob[] = [];
  const completedScans: Parameters<TSecretScanningLegacyPorts["recordScanCompleted"]>[0][] = [];
  const legacyPorts = new LegacyPorts();
  legacyPorts.register({
    processNotification: async (job) => {
      notifications.push(job);
    },
    recordScanCompleted: (scan) => {
      completedScans.push(scan);
    },
    actorContextService: {
      system: async ({ orgId }) => actorIn(platformPrincipal(), orgId)
    }
  });

  const permissionService = new SecretScanningPermissionService(
    new FakeProjectPermissionService(projectsService, accessControl.actorGrantsService)
  );
  const dataSourceAccess = new DataSourceAccess(stores.dataSourceStore, permissionService, licenseService);
  const scanAuditRecorder = new ScanAuditRecorder(projectsService, auditLogRecorderService, (input) =>
    legacyPorts.get().actorContextService.system(input)
  );
  const scanQueue = new ScanQueue(queue);
  const scanOutcome = new ScanOutcome(transactionRunner, projectsService, eventEmitterService);

  const addProject = (orgId: string) => {
    const id = randomUUID();
    projectsService.rows.set(id, {
      id,
      name: `project-${id}`,
      slug: `project-${id}`,
      orgId,
      type: ProjectType.SecretScanning,
      enforceEncryptedSecretManagerSecretMetadata: false
    });
    state.seedProject({ projectId: id, orgId });
    licenseService.setPlan(orgId, { secretScanning: true });
    return { projectId: id, orgId };
  };
  const project = addProject(randomUUID());

  // The context to act as a user of the project's org, who is a member of the project when given a role.
  const user = async ({
    role,
    projectId = project.projectId,
    orgId = project.orgId
  }: { role?: string; projectId?: string; orgId?: string } = {}) => {
    const id = randomUUID();
    if (role) {
      await accessControl.seed.membership({
        scope: AccessScope.Project,
        orgId,
        projectId,
        actor: { userId: id },
        roles: [{ role }]
      });
    }
    return actorIn(userPrincipal({ id, username: `user-${id}` }, AuthMethod.EMAIL), orgId);
  };
  const admin = () => user({ role: ProjectMembershipRole.Admin });

  const addConnection = (
    type: SecretScanningDataSource = SecretScanningDataSource.GitHub,
    connection: Partial<TFakeConnection> = {}
  ) =>
    connectionAccessService.add({
      orgId: project.orgId,
      app: SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP[type],
      ...connection
    });

  const scenario = buildScenario({
    stores,
    newProject: async () => project,
    newConnectionId: async (orgId, type) => addConnection(type, { orgId }).id,
    newUserId: async () => randomUUID(),
    seed: inMemoryRowSeeder(state),
    inTransaction: (work) => transactionRunner.run(({ stores: transactionStores }) => work(transactionStores))
  });

  return {
    ...stores,
    state,
    transactionRunner,
    seed: scenario,
    project,
    addProject,
    addConnection,
    user,
    admin,
    accessControl,
    projectsService,
    licenseService,
    kmsDataKeyService,
    instanceConfigService,
    connectionAccessService,
    alertLifecycleService,
    eventEmitterService,
    auditLogRecorderService,
    scannerClient,
    gitHubChecksClient,
    providerClients,
    queue,
    scanQueue,
    fullScanLeaseCache: new FullScanLeaseCache(keyStore),
    dataSourceMutexCache: new DataSourceMutexCache(keyStore),
    webhookCredentialCipher: new WebhookCredentialCipher(kmsDataKeyService),
    permissionService,
    dataSourceAccess,
    scanAuditRecorder,
    scanOutcome,
    scanScheduler: new ScanScheduler(
      transactionRunner,
      stores.resourceStore,
      stores.scanStore,
      scanQueue,
      scanOutcome,
      providerClients
    ),
    legacyPorts,
    // What the legacy ports were handed.
    notifications,
    completedScans
  };
};
