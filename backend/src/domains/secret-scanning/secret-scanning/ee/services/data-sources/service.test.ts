import { packRules } from "@casl/ability/extra";

import { ProjectMembershipRole } from "@app/db/schemas";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { AlertChannelType, AlertPrincipalType } from "@app/domains/platform/alerting/ce/module";
import {
  ProjectPermissionSecretScanningDataSourceActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { logger } from "@app/lib/logger";

import type { TDataSourceRecord } from "../../models/data-source";
import { GitLabDataSourceScope } from "../../models/providers/gitlab/gitlab-secret-scanning-enums";
import { SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import type { TSecretScanningStores, TSecretScanningTransactionRunner } from "../dependencies";
import type { TDataSourceRef } from "../helpers/data-source-access";
import { DataSourcesService, type TCreateDataSourceInput } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { GitHub, GitLab, Bitbucket } = SecretScanningDataSource;

const BITBUCKET_CONFIG = { workspaceSlug: "ws", includeRepos: ["*"] } as unknown as TDataSourceRecord["config"];
const NO_WEBHOOK = { isScanNewCommitsEnabled: false, isDiscoveryEnabled: false };

const EMAIL_TO_ADMINS = (projectId: string) => ({
  name: "Email",
  channelType: AlertChannelType.Email as const,
  config: {},
  recipients: [{ principalType: AlertPrincipalType.ProjectAdmins, principalId: projectId }]
});

const setup = async () => {
  const bench = buildSecretScanning();
  const { project, state } = bench;

  const buildService = (transactionRunner: TSecretScanningTransactionRunner = bench.transactionRunner) =>
    new DataSourcesService(
      transactionRunner,
      bench.dataSourceStore,
      bench.resourceStore,
      bench.dataSourceAccess,
      bench.permissionService,
      bench.licenseService,
      bench.projectsService,
      bench.connectionAccessService,
      bench.alertLifecycleService,
      bench.webhookCredentialCipher,
      bench.dataSourceMutexCache,
      bench.providerClients
    );
  // Runs `change` as each transaction starts, on the stores it gets.
  const serviceWith = (change: (stores: TSecretScanningStores) => void) =>
    buildService({
      run: (work) =>
        bench.transactionRunner.run((context) => {
          change(context.stores);
          return work(context);
        }),
      within: (tx) => bench.transactionRunner.within(tx)
    });
  const serviceFailingToCommit = () =>
    buildService({
      run: (work) =>
        bench.transactionRunner.run(async (context) => {
          await work(context);
          throw new Error("commit failed");
        }),
      within: (tx) => bench.transactionRunner.within(tx)
    });

  const actor = await bench.admin();
  const service = buildService();
  const newInput = (
    type: SecretScanningDataSource,
    overrides: Partial<TCreateDataSourceInput> = {}
  ): TCreateDataSourceInput => ({
    actor,
    type,
    name: "acme",
    projectId: project.projectId,
    connectionId: bench.addConnection(type, { credentials: { installationId: "42" } }).id,
    config: type === Bitbucket ? BITBUCKET_CONFIG : ({ includeRepos: ["*"] } as unknown as TDataSourceRecord["config"]),
    ...overrides
  });
  const refTo = ({ id, type }: { id: string; type: SecretScanningDataSource }) => ({ actor, type, dataSourceId: id });
  const saved = (id: string) => state.dataSources.get(id);
  const credentialsOf = async (id: string) => {
    const encrypted = saved(id)?.encryptedCredentials;
    if (!encrypted) return null;
    return (await bench.webhookCredentialCipher.forProject(project.projectId)).decrypt(encrypted);
  };
  // A member of the project who may do only these things with its data sources.
  const userWho = async (...actions: ProjectPermissionSecretScanningDataSourceActions[]) => {
    const member = await bench.user({ role: ProjectMembershipRole.NoAccess });
    await bench.accessControl.seed.privilege({
      actor: { userId: member.principal.id },
      orgId: project.orgId,
      projectId: project.projectId,
      permissions: packRules([{ action: actions, subject: ProjectPermissionSub.SecretScanningDataSources }])
    });
    return member;
  };

  return {
    ...bench,
    actor,
    service,
    buildService,
    serviceWith,
    serviceFailingToCommit,
    newInput,
    refTo,
    saved,
    credentialsOf,
    userWho,
    hooksOf: (type: SecretScanningDataSource) => [...bench.providerClients[type].webhooks.values()],
    preparedInputs: (kind: "default" | "new-resource") =>
      bench.alertLifecycleService.prepared.filter((alert) => alert.kind === kind).map(({ input }) => input)
  };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("DataSourcesService permissions", () => {
  const { Read, Create, Edit, Delete } = ProjectPermissionSecretScanningDataSourceActions;

  test.each<{
    method: string;
    action: ProjectPermissionSecretScanningDataSourceActions;
    call: (service: DataSourcesService, ref: TDataSourceRef & { projectId: string }) => Promise<unknown>;
  }>([
    { method: "listDataSources", action: Read, call: (service, ref) => service.listDataSources(ref) },
    {
      method: "listDataSourcesWithDetails",
      action: Read,
      call: (service, ref) => service.listDataSourcesWithDetails(ref)
    },
    { method: "getDataSourceById", action: Read, call: (service, ref) => service.getDataSourceById(ref) },
    {
      method: "getDataSourceByName",
      action: Read,
      call: (service, ref) => service.getDataSourceByName({ ...ref, name: "acme" })
    },
    {
      method: "updateDataSource",
      action: Edit,
      call: (service, { actor, type, dataSourceId }) =>
        service.updateDataSource({ actor, type, dataSourceId, name: "renamed" })
    },
    { method: "deleteDataSource", action: Delete, call: (service, ref) => service.deleteDataSource(ref) }
  ])("should let a member $method with $action and no other permission", async ({ action, call }) => {
    // Setup
    const { service, seed, project, refTo, userWho } = await setup();
    const ref = { ...refTo(await seed.dataSource({ project, name: "acme" })), projectId: project.projectId };
    const others = Object.values(ProjectPermissionSecretScanningDataSourceActions).filter((other) => other !== action);

    // Assert
    await expect(call(service, { ...ref, actor: await userWho(...others) })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    await expect(call(service, { ...ref, actor: await userWho(action) })).resolves.toBeDefined();
  });

  test("should let a member create with the create permission and no other", async () => {
    // Setup
    const { service, newInput, userWho } = await setup();

    // Assert
    await expect(
      service.createDataSource(newInput(Bitbucket, { actor: await userWho(Read, Edit, Delete) }))
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(
      service.createDataSource(newInput(Bitbucket, { actor: await userWho(Create) }))
    ).resolves.toBeDefined();
  });
});

describe("DataSourcesService.listDataSources", () => {
  test("should list the project's data sources of a type, without the webhook's credentials", async () => {
    // Setup
    const { service, seed, project, addProject, actor } = await setup();
    const gitHub = await seed.dataSource({ project, encryptedCredentials: Buffer.from("secret") });
    await seed.dataSource({ project, type: GitLab });
    await seed.dataSource({ project: addProject(project.orgId) });
    const { encryptedCredentials, ...record } = gitHub;

    // Action
    const all = await service.listDataSources({ actor, projectId: project.projectId });
    const ofType = await service.listDataSources({ actor, projectId: project.projectId, type: GitHub });

    // Assert
    expect(all).toHaveLength(2);
    expect(ofType).toEqual([
      { ...record, connection: { id: gitHub.connectionId, name: expect.any(String) as unknown, app: "github-radar" } }
    ]);
  });

  test("should give each data source its own details, leaving out one whose connection is gone", async () => {
    // Setup
    const { service, seed, project, actor, connectionAccessService } = await setup();
    const gone = await seed.dataSource({ project });
    connectionAccessService.connections.delete(gone.connectionId!);
    const empty = await seed.dataSource({ project });
    const scanned = await seed.dataSource({ project });
    await seed.locatedFinding(await seed.scan({ resourceId: (await seed.resource({ dataSourceId: scanned.id })).id }));

    // Action
    const listed = await service.listDataSourcesWithDetails({ actor, projectId: project.projectId });

    // Assert
    expect(listed).toHaveLength(2);
    expect(listed.find(({ id }) => id === empty.id)).toMatchObject({ resourceCount: 0, unresolvedFindings: null });
    expect(listed.find(({ id }) => id === scanned.id)).toMatchObject({ resourceCount: 1, unresolvedFindings: 1 });
  });

  test("should refuse without the plan, or to someone outside the project", async () => {
    // Setup
    const { service, project, actor, user, licenseService } = await setup();
    const { projectId } = project;

    // Assert
    await expect(service.listDataSources({ actor: await user(), projectId })).rejects.toThrow();
    licenseService.setPlan(project.orgId, { secretScanning: false });
    await expect(service.listDataSources({ actor, projectId })).rejects.toThrow(
      "Failed to access Secret Scanning Data Sources due to plan restriction. Upgrade plan to enable Secret Scanning."
    );
  });
});

describe("DataSourcesService.getDataSourceById", () => {
  test("should find it by ID and by name", async () => {
    // Setup
    const { service, seed, project, user, refTo } = await setup();
    const actor = await user({ role: ProjectMembershipRole.Viewer });
    const dataSource = await seed.dataSource({ project, name: "acme" });
    const byName = { actor, projectId: project.projectId, name: "acme" };

    // Action
    const view = await service.getDataSourceById({ ...refTo(dataSource), actor });

    // Assert
    expect(view).toMatchObject({ id: dataSource.id, connection: { id: dataSource.connectionId } });
    await expect(service.getDataSourceByName({ ...byName, type: GitHub })).resolves.toEqual(view);
    await expect(service.getDataSourceByName({ ...byName, type: GitLab })).rejects.toThrow(
      `Secret Scanning Data Source with ID "${dataSource.id}" is not configured for GitLab`
    );
    await expect(service.getDataSourceByName({ ...byName, type: GitHub, name: "other" })).rejects.toThrow(
      new EntityNotFoundError({ message: 'Could not find GitHub Data Source with name "other"' })
    );
  });

  test("should refuse without the plan, by ID and by name", async () => {
    // Setup
    const { service, seed, project, actor, refTo, licenseService } = await setup();
    const dataSource = await seed.dataSource({ project, name: "acme" });
    licenseService.setPlan(project.orgId, { secretScanning: false });
    const refusal =
      "Failed to access Secret Scanning Data Source due to plan restriction. Upgrade plan to enable Secret Scanning.";

    // Assert
    await expect(service.getDataSourceById(refTo(dataSource))).rejects.toThrow(refusal);
    await expect(
      service.getDataSourceByName({ actor, projectId: project.projectId, type: GitHub, name: "acme" })
    ).rejects.toThrow(refusal);
  });

  test("should not find one whose connection is gone", async () => {
    // Setup
    const { service, seed, project, refTo, connectionAccessService } = await setup();
    const dataSource = await seed.dataSource({ project });
    connectionAccessService.connections.clear();

    // Assert
    await expect(service.getDataSourceById(refTo(dataSource))).rejects.toThrow(
      `Could not find GitHub Data Source with ID "${dataSource.id}"`
    );
  });
});

describe("DataSourcesService.createDataSource", () => {
  test("should save the data source with its webhook bound to it", async () => {
    // Setup
    const { service, newInput, saved, credentialsOf, hooksOf } = await setup();
    const input = newInput(Bitbucket, { description: "the workspace" });

    // Action
    const view = await service.createDataSource(input);

    // Assert
    expect(view).toMatchObject({
      name: "acme",
      description: "the workspace",
      isScanNewCommitsEnabled: true,
      connection: { id: input.connectionId }
    });
    expect(view).not.toHaveProperty("encryptedCredentials");
    expect(saved(view.id)).toMatchObject({ connectionId: input.connectionId, externalId: null });
    expect(await credentialsOf(view.id)).toMatchObject({ webhookId: "1" });
    expect(hooksOf(Bitbucket)).toEqual([{ hookId: "1", dataSourceId: view.id }]);
  });

  test("should save a GitHub data source with its installation and no credentials", async () => {
    // Setup
    const { service, newInput, saved } = await setup();

    // Action
    const { id } = await service.createDataSource(newInput(GitHub));

    // Assert
    expect(saved(id)).toMatchObject({ externalId: "42", encryptedCredentials: null });
  });

  test("should register no webhook when there is nothing to listen for", async () => {
    // Setup
    const { service, newInput, credentialsOf, hooksOf } = await setup();

    // Action
    const { id } = await service.createDataSource(newInput(Bitbucket, NO_WEBHOOK));

    // Assert
    expect(hooksOf(Bitbucket)).toEqual([]);
    expect(await credentialsOf(id)).toBeNull();
  });

  test("should give every new data source its default alerts, bound to it", async () => {
    // Setup
    const { service, newInput, project, preparedInputs, alertLifecycleService } = await setup();

    // Action
    const { id } = await service.createDataSource(newInput(Bitbucket));

    // Assert
    const defaults = {
      resourceId: id,
      orgId: project.orgId,
      recipients: [{ principalType: AlertPrincipalType.ProjectAdmins, principalId: project.projectId }]
    };
    expect(preparedInputs("default")).toEqual([
      expect.objectContaining({ ...defaults, eventType: SecretScanningAlertEvent.SecretsDetected }),
      expect.objectContaining({ ...defaults, eventType: SecretScanningAlertEvent.ScanFailed })
    ]);
    expect(alertLifecycleService.applied).toHaveLength(2);
    expect(alertLifecycleService.applied.every(({ transaction }) => transaction !== null)).toBe(true);
  });

  test("should create the alerts its creator chose instead of the defaults", async () => {
    // Setup
    const { service, newInput, project, actor, preparedInputs, alertLifecycleService } = await setup();
    const channels = [EMAIL_TO_ADMINS(project.projectId)];

    // Action
    const { id } = await service.createDataSource(
      newInput(Bitbucket, { alerts: [{ eventType: SecretScanningAlertEvent.ScanFailed, channels }] })
    );

    // Assert
    expect(preparedInputs("default")).toEqual([]);
    expect(preparedInputs("new-resource")).toEqual([
      expect.objectContaining({
        resourceId: id,
        projectId: project.projectId,
        eventType: SecretScanningAlertEvent.ScanFailed,
        name: "Secret scanning failed",
        channels,
        actor
      })
    ]);
    expect(alertLifecycleService.applied).toHaveLength(1);
  });

  test("should create no alerts when given an empty list", async () => {
    // Setup
    const { service, newInput, alertLifecycleService } = await setup();

    // Action
    await service.createDataSource(newInput(Bitbucket, { alerts: [] }));

    // Assert
    expect(alertLifecycleService.prepared).toEqual([]);
    expect(alertLifecycleService.applied).toEqual([]);
  });

  test("should refuse chosen alerts, even none, to a creator who can't edit data sources", async () => {
    // Setup
    const { service, newInput, userWho, state, hooksOf } = await setup();
    const actor = await userWho(
      ProjectPermissionSecretScanningDataSourceActions.Create,
      ProjectPermissionSecretScanningDataSourceActions.Read
    );

    // Action
    const result = service.createDataSource(newInput(Bitbucket, { actor, alerts: [] }));

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({
        message:
          "Choosing alerts while creating a data source requires permission to edit data sources. Leave alerts out to create the default alerts."
      })
    );
    expect(state.dataSources.size).toBe(0);
    expect(hooksOf(Bitbucket)).toEqual([]);
    await expect(service.createDataSource(newInput(Bitbucket, { actor }))).resolves.toMatchObject({ name: "acme" });
  });

  test("should finish creating the webhook before the transaction, so a slow provider holds no database connection", async () => {
    // Setup
    const { service, newInput, providerClients, transactionRunner, hooksOf } = await setup();
    const run = vi.spyOn(transactionRunner, "run");
    const client = providerClients[Bitbucket];
    const createWebhook = client.createWebhook.bind(client);
    const answer = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    vi.spyOn(client, "createWebhook").mockImplementation(async (input) => {
      asked.resolve();
      await answer.promise;
      return createWebhook(input);
    });

    // Action
    const result = service.createDataSource(newInput(Bitbucket));
    await asked.promise;
    await new Promise(setImmediate);
    const transactionsWhileWaiting = run.mock.calls.length;
    answer.resolve();
    const { id } = await result;

    // Assert
    expect(transactionsWhileWaiting).toBe(0);
    expect(hooksOf(Bitbucket)).toEqual([expect.objectContaining({ dataSourceId: id })]);
  });

  test("should save nothing when the provider refuses the webhook", async () => {
    // Setup
    const { service, newInput, state, providerClients } = await setup();
    providerClients[Bitbucket].failures.set("createWebhook", new Error("provider refused"));

    // Action
    const result = service.createDataSource(newInput(Bitbucket));

    // Assert
    await expect(result).rejects.toThrow("provider refused");
    expect(state.dataSources.size).toBe(0);
  });

  test("should remove the webhook when the commit itself fails", async () => {
    // Setup
    const { serviceFailingToCommit, newInput, state, hooksOf } = await setup();

    // Action
    const result = serviceFailingToCommit().createDataSource(newInput(Bitbucket));

    // Assert
    await expect(result).rejects.toThrow("commit failed");
    expect(hooksOf(Bitbucket)).toEqual([]);
    expect(state.dataSources.size).toBe(0);
  });

  test("should create no webhook when the key for its credentials can't be read", async () => {
    // Setup
    const { service, newInput, kmsDataKeyService, providerClients } = await setup();
    vi.spyOn(kmsDataKeyService, "createCipherPairWithDataKey").mockRejectedValue(new Error("KMS is down"));

    // Assert
    await expect(service.createDataSource(newInput(Bitbucket))).rejects.toThrow("KMS is down");
    expect(providerClients[Bitbucket].callsTo("createWebhook")).toEqual([]);
  });

  test("should report the original failure and log the webhook it couldn't remove", async () => {
    // Setup
    const { serviceFailingToCommit, newInput, project, providerClients } = await setup();
    providerClients[Bitbucket].failures.set("removeWebhook", new Error("provider is down"));

    // Action
    const result = serviceFailingToCommit().createDataSource(newInput(Bitbucket));

    // Assert
    await expect(result).rejects.toThrow("commit failed");
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "provider is down" }),
      `Failed to remove the webhook of a Secret Scanning Data Source that was not created [projectId=${project.projectId}]`
    );
  });

  test("should refuse a name the project already uses and remove the webhook", async () => {
    // Setup
    const { service, newInput, project, hooksOf } = await setup();
    const { id } = await service.createDataSource(newInput(Bitbucket));

    // Action
    const result = service.createDataSource(newInput(Bitbucket));

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: `A Secret Scanning Data Source with the name "acme" already exists for the project with ID "${project.projectId}"`
      })
    );
    expect(hooksOf(Bitbucket).map(({ dataSourceId }) => dataSourceId)).toEqual([id]);
  });

  test("should refuse a connection or a GitHub installation another data source uses", async () => {
    // Setup
    const { service, newInput, project, hooksOf } = await setup();
    const bitbucket = newInput(Bitbucket);
    await service.createDataSource(bitbucket);
    await service.createDataSource(newInput(GitHub, { name: "github" }));

    // Assert
    await expect(service.createDataSource({ ...bitbucket, name: "second" })).rejects.toThrow(
      "This App Connection is already in use by another Secret Scanning Data Source"
    );
    await expect(service.createDataSource(newInput(GitHub, { name: "third" }))).rejects.toThrow(
      `A Data Source already exists for this GitHub Radar Connection in the Project with ID "${project.projectId}"`
    );
    expect(hooksOf(Bitbucket)).toHaveLength(1);
  });

  test("should set nothing up at the provider when an alert is refused", async () => {
    // Setup
    const { service, newInput, alertLifecycleService, providerClients } = await setup();
    alertLifecycleService.prepareFailure = new RuleViolationError({ message: "bad channel" });

    // Assert
    await expect(service.createDataSource(newInput(Bitbucket))).rejects.toThrow("bad channel");
    expect(providerClients[Bitbucket].calls).toEqual([]);
  });

  test("should check discovery, the plan, permissions and the connection, in that order", async () => {
    // Setup
    const { service, newInput, project, user, licenseService, connectionAccessService, state } = await setup();
    const member = await user({ role: ProjectMembershipRole.Member });
    connectionAccessService.connectFailure = new PermissionDeniedError({ message: "no connect" });
    licenseService.setPlan(project.orgId, { secretScanning: false });
    const input = newInput(GitLab, { actor: member, config: { scope: GitLabDataSourceScope.Account } as never });

    // Assert
    await expect(service.createDataSource({ ...input, isDiscoveryEnabled: true })).rejects.toThrow(
      "Discovering new projects requires a GitLab group scope."
    );
    await expect(service.createDataSource(input)).rejects.toThrow(
      "Failed to create Secret Scanning Data Source due to plan restriction."
    );
    licenseService.setPlan(project.orgId, { secretScanning: true });
    await expect(service.createDataSource(input)).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(service.createDataSource(input)).rejects.not.toThrow("no connect");
    await expect(service.createDataSource(newInput(GitLab))).rejects.toThrow("no connect");
    expect(state.dataSources.size).toBe(0);
  });
});

describe("DataSourcesService.updateDataSource", () => {
  test("should save the settings and say when discovery was turned on", async () => {
    // Setup
    const { service, newInput, refTo, saved, hooksOf } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket, { isDiscoveryEnabled: false }));

    // Action
    const enabled = await service.updateDataSource({ ...refTo(created), isDiscoveryEnabled: true });
    const renamed = await service.updateDataSource({ ...refTo(created), name: "renamed", isDiscoveryEnabled: true });

    // Assert
    expect(enabled.isDiscoveryNewlyEnabled).toBe(true);
    expect(renamed.isDiscoveryNewlyEnabled).toBe(false);
    expect(renamed.dataSource).toMatchObject({ name: "renamed", connection: { id: created.connectionId } });
    expect(renamed.dataSource).not.toHaveProperty("encryptedCredentials");
    expect(saved(created.id)).toMatchObject({ name: "renamed", isDiscoveryEnabled: true });
    expect(hooksOf(Bitbucket)).toHaveLength(1);
  });

  test("should set a webhook up for what the update saves, and remove it once nothing listens", async () => {
    // Setup
    const { service, newInput, refTo, credentialsOf, hooksOf, providerClients } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket, NO_WEBHOOK));
    const config = { ...BITBUCKET_CONFIG, includeRepos: ["acme/one"] } as unknown as TDataSourceRecord["config"];

    // Action
    await service.updateDataSource({ ...refTo(created), isScanNewCommitsEnabled: true, config });

    // Assert
    expect(hooksOf(Bitbucket)).toEqual([{ hookId: "1", dataSourceId: created.id }]);
    expect(await credentialsOf(created.id)).toMatchObject({ webhookId: "1" });
    expect(providerClients[Bitbucket].callsTo("createWebhook")).toEqual([
      expect.objectContaining({ dataSource: expect.objectContaining({ config }) as unknown })
    ]);

    await service.updateDataSource({ ...refTo(created), isScanNewCommitsEnabled: false });
    expect(hooksOf(Bitbucket)).toEqual([]);
    expect(await credentialsOf(created.id)).toBeNull();
  });

  test("should hook every project a GitLab account already has", async () => {
    // Setup
    const { service, seed, project, refTo, hooksOf } = await setup();
    const dataSource = await seed.dataSource({
      project,
      type: GitLab,
      config: { scope: GitLabDataSourceScope.Account } as TDataSourceRecord["config"],
      ...NO_WEBHOOK
    });
    await seed.resource({ dataSourceId: dataSource.id, name: "acme/one" });
    await seed.resource({ dataSourceId: dataSource.id, name: "acme/two" });

    // Action
    await service.updateDataSource({ ...refTo(dataSource), isScanNewCommitsEnabled: true });

    // Assert
    const hookedNames = hooksOf(GitLab).map(({ resourceName }) => resourceName);
    expect(hookedNames.sort()).toEqual(["acme/one", "acme/two"]);
  });

  test("should remove the new webhook when the update is rejected", async () => {
    // Setup
    const { service, newInput, refTo, saved, hooksOf } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket, NO_WEBHOOK));
    await service.createDataSource(newInput(Bitbucket, { ...NO_WEBHOOK, name: "taken" }));

    // Action
    const result = service.updateDataSource({ ...refTo(created), name: "taken", isScanNewCommitsEnabled: true });

    // Assert
    await expect(result).rejects.toThrow('A Secret Scanning Data Source with the name "taken" already exists');
    expect(hooksOf(Bitbucket)).toEqual([]);
    expect(saved(created.id)).toMatchObject({ name: "acme", isScanNewCommitsEnabled: false });
  });

  test("should remove the new webhook when the data source is deleted meanwhile", async () => {
    // Setup
    const { service, newInput, refTo, dataSourceStore, hooksOf } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket, NO_WEBHOOK));
    vi.spyOn(dataSourceStore, "saveSettings").mockResolvedValue(null);

    // Action
    const result = service.updateDataSource({ ...refTo(created), isScanNewCommitsEnabled: true });

    // Assert
    await expect(result).rejects.toThrow("no longer exists");
    expect(hooksOf(Bitbucket)).toEqual([]);
  });

  test("should keep the working webhook when an update that drops it is rejected", async () => {
    // Setup
    const { service, newInput, refTo, credentialsOf, hooksOf } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket));
    await service.createDataSource(newInput(Bitbucket, { ...NO_WEBHOOK, name: "taken" }));

    // Action
    const result = service.updateDataSource({ ...refTo(created), name: "taken", ...NO_WEBHOOK });

    // Assert
    await expect(result).rejects.toThrow("already exists");
    expect(hooksOf(Bitbucket)).toHaveLength(1);
    expect(await credentialsOf(created.id)).toMatchObject({ webhookId: "1" });
  });

  test("should save the update and log a webhook it couldn't remove", async () => {
    // Setup
    const { service, newInput, refTo, saved, project, providerClients } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket));
    providerClients[Bitbucket].failures.set("removeWebhook", new Error("provider is down"));

    // Action
    await service.updateDataSource({ ...refTo(created), ...NO_WEBHOOK });

    // Assert
    expect(saved(created.id)).toMatchObject({ ...NO_WEBHOOK, encryptedCredentials: null });
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "provider is down" }),
      `secretScanningV2Service: Failed to remove webhook after update [dataSourceId=${created.id}] [projectId=${project.projectId}]`
    );
  });

  test("should set no webhook up when the key can't be read", async () => {
    // Setup
    const { service, newInput, refTo, kmsDataKeyService, providerClients } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket, NO_WEBHOOK));
    vi.spyOn(kmsDataKeyService, "createCipherPairWithDataKey").mockRejectedValue(new Error("KMS is down"));

    // Assert
    await expect(service.updateDataSource({ ...refTo(created), isScanNewCommitsEnabled: true })).rejects.toThrow(
      "KMS is down"
    );
    expect(providerClients[Bitbucket].callsTo("createWebhook")).toEqual([]);
  });

  test("should change nothing for an actor who may not use the connection", async () => {
    // Setup
    const { service, newInput, refTo, saved, hooksOf, connectionAccessService } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket));
    connectionAccessService.connectFailure = new PermissionDeniedError({ message: "no connect" });

    // Assert
    await expect(service.updateDataSource({ ...refTo(created), name: "renamed", ...NO_WEBHOOK })).rejects.toThrow(
      "no connect"
    );
    expect(saved(created.id)).toMatchObject({ name: "acme", isScanNewCommitsEnabled: true });
    expect(hooksOf(Bitbucket)).toHaveLength(1);
  });

  test("should refuse without the plan, and a second change while one is running", async () => {
    // Setup
    const { service, seed, project, refTo, licenseService, dataSourceMutexCache, saved } = await setup();
    const dataSource = await seed.dataSource({ project, name: "acme" });
    const input = { ...refTo(dataSource), name: "renamed" };

    // Assert
    await dataSourceMutexCache.runExclusive(dataSource.id, async () => {
      await expect(service.updateDataSource(input)).rejects.toBeInstanceOf(StateConflictError);
      await expect(service.deleteDataSource(refTo(dataSource))).rejects.toBeInstanceOf(StateConflictError);
    });
    licenseService.setPlan(project.orgId, { secretScanning: false });
    await expect(service.updateDataSource(input)).rejects.toThrow(
      "Failed to update Secret Scanning Data Source due to plan restriction."
    );
    await expect(service.deleteDataSource(refTo(dataSource))).rejects.toThrow(
      "Failed to delete Secret Scanning Data Source due to plan restriction."
    );
    expect(saved(dataSource.id)).toMatchObject({ name: "acme" });
  });
});

describe("DataSourcesService.deleteDataSource", () => {
  test("should remove the webhook, the alerts and everything it scanned, keeping a finding found elsewhere", async () => {
    // Setup
    const { service, newInput, refTo, seed, state, project, hooksOf, alertLifecycleService } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket));
    const scan = await seed.scan({ resourceId: (await seed.resource({ dataSourceId: created.id })).id });
    const only = await seed.locatedFinding(scan);
    const shared = await seed.locatedFinding(scan);
    const other = await seed.resource({ dataSourceId: (await seed.dataSource({ project })).id });
    await seed.location(await seed.scan({ resourceId: other.id }), shared.id);

    // Action
    const deleted = await service.deleteDataSource(refTo(created));

    // Assert
    expect(deleted).toMatchObject({ id: created.id, name: "acme", connection: { id: created.connectionId } });
    expect(deleted).not.toHaveProperty("encryptedCredentials");
    expect(state.dataSources.has(created.id)).toBe(false);
    expect([...state.resources.keys()]).toEqual([other.id]);
    expect(state.findings.has(only.id)).toBe(false);
    expect(state.findings.get(shared.id)).toMatchObject({ resourceId: other.id });
    expect(hooksOf(Bitbucket)).toEqual([]);
    expect(alertLifecycleService.deletedForDeletedResource).toEqual([
      { transaction: expect.anything() as unknown, resourceType: "secret-scanning.data-source", resourceId: created.id }
    ]);
  });

  test("should delete it and its webhook for an actor who may not use the connection", async () => {
    // Setup
    const { service, newInput, refTo, saved, hooksOf, connectionAccessService } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket));
    connectionAccessService.connectFailure = new PermissionDeniedError({ message: "no connect" });

    // Action
    await service.deleteDataSource(refTo(created));

    // Assert
    expect(saved(created.id)).toBeUndefined();
    expect(hooksOf(Bitbucket)).toEqual([]);
  });

  test("should keep a finding saved after the batches when it is also found elsewhere", async () => {
    // Setup
    const { buildService, transactionRunner, seed, project, refTo, saved, state } = await setup();
    const dataSource = await seed.dataSource({ project });
    const scan = await seed.scan({ resourceId: (await seed.resource({ dataSourceId: dataSource.id })).id });
    const other = await seed.resource({ dataSourceId: (await seed.dataSource({ project })).id });
    const otherScan = await seed.scan({ resourceId: other.id });
    const lateIds: string[] = [];
    let runs = 0;
    const service = buildService({
      run: async (work) => {
        runs += 1;
        // The first run detached the only batch, and this one deletes.
        if (runs === 2) {
          const { id } = await seed.locatedFinding(scan);
          await seed.location(otherScan, id);
          lateIds.push(id);
        }
        return transactionRunner.run(work);
      },
      within: (tx) => transactionRunner.within(tx)
    });

    // Action
    await service.deleteDataSource(refTo(dataSource));

    // Assert
    expect(saved(dataSource.id)).toBeUndefined();
    expect([...state.findings.values()]).toEqual([expect.objectContaining({ id: lateIds[0], resourceId: other.id })]);
  });

  test("should delete nothing when the webhook can't be removed", async () => {
    // Setup
    const { service, newInput, refTo, saved, providerClients, alertLifecycleService } = await setup();
    const created = await service.createDataSource(newInput(Bitbucket));
    providerClients[Bitbucket].failures.set("removeWebhook", new Error("can't sign in"));

    // Assert
    await expect(service.deleteDataSource(refTo(created))).rejects.toThrow("can't sign in");
    expect(saved(created.id)).toBeDefined();
    expect(alertLifecycleService.deletedForDeletedResource).toEqual([]);
  });

  test("should keep the data source, its resources and their scans when the last step fails", async () => {
    // Setup
    const { serviceWith, seed, project, refTo, state } = await setup();
    const dataSource = await seed.dataSource({ project });
    const resource = await seed.resource({ dataSourceId: dataSource.id });
    const scan = await seed.scan({ resourceId: resource.id });
    const service = serviceWith(({ dataSourceStore }) => {
      // eslint-disable-next-line no-param-reassign
      dataSourceStore.deleteById = async () => {
        throw new Error("delete failed");
      };
    });

    // Assert
    await expect(service.deleteDataSource(refTo(dataSource))).rejects.toThrow("delete failed");
    expect(state.dataSources.has(dataSource.id)).toBe(true);
    expect(state.resources.has(resource.id)).toBe(true);
    expect(state.scans.has(scan.id)).toBe(true);
  });
});
