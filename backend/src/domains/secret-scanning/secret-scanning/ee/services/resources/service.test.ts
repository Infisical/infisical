import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { ProjectMembershipRole } from "@app/db/schemas";
import { PermissionDeniedError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import {
  ProjectPermissionSecretScanningDataSourceActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { logger } from "@app/lib/logger";
import { OrderByDirection } from "@app/lib/types";

import type { TDataSourceRecord } from "../../models/data-source";
import { GitLabDataSourceScope } from "../../models/providers/gitlab/gitlab-secret-scanning-enums";
import {
  SecretScanningDataSource,
  SecretScanningResourceOrderBy,
  SecretScanningScanTrigger
} from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import type { TSecretScanningStores } from "../dependencies";
import type { TDataSourceRef } from "../helpers/data-source-access";
import type { TScheduleFullScansInput } from "../helpers/scan-scheduler";
import { ResourcesService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const REPOSITORIES = [
  { externalId: "2", name: "acme/two" },
  { externalId: "1", name: "acme/one" }
];

const FIRST_PAGE = {
  orderBy: SecretScanningResourceOrderBy.Name,
  orderDirection: OrderByDirection.ASC,
  offset: 0,
  limit: 10
};

const GITLAB_ACCOUNT = {
  type: SecretScanningDataSource.GitLab,
  config: { scope: GitLabDataSourceScope.Account } as TDataSourceRecord["config"],
  isDiscoveryEnabled: false
};

const setup = async (overrides: Partial<TDataSourceRecord> = {}) => {
  const bench = buildSecretScanning();
  const { seed, project, state, queue } = bench;
  const buildService = ({
    change,
    beforeDelete,
    scanScheduler = bench.scanScheduler
  }: {
    // Runs as each transaction starts, on the stores it gets.
    change?: (stores: TSecretScanningStores) => void;
    // Runs once the findings were detached in batches, before the transaction that deletes.
    beforeDelete?: () => Promise<void>;
    scanScheduler?: Pick<typeof bench.scanScheduler, "scheduleFullScans">;
  } = {}) => {
    let runs = 0;
    return new ResourcesService(
      {
        run: async (work) => {
          runs += 1;
          if (runs === 2) await beforeDelete?.();
          return bench.transactionRunner.run((context) => {
            change?.(context.stores);
            return work(context);
          });
        },
        within: (tx) => bench.transactionRunner.within(tx)
      },
      bench.resourceStore,
      bench.dataSourceAccess,
      bench.connectionAccessService,
      bench.webhookCredentialCipher,
      bench.dataSourceMutexCache,
      bench.providerClients,
      scanScheduler
    );
  };

  const dataSource = await seed.dataSource({ project, ...overrides });
  const provider = bench.providerClients[dataSource.type];
  provider.resources = [...REPOSITORIES];
  const refFor = async (role: string) => ({
    actor: await bench.user({ role }),
    type: dataSource.type,
    dataSourceId: dataSource.id
  });
  // A member of the project who may do only these things with its data sources.
  const userWho = async (...actions: ProjectPermissionSecretScanningDataSourceActions[]) => {
    const actor = await bench.user({ role: ProjectMembershipRole.NoAccess });
    await bench.accessControl.seed.privilege({
      actor: { userId: actor.principal.id },
      orgId: project.orgId,
      projectId: project.projectId,
      permissions: packRules([{ action: actions, subject: ProjectPermissionSub.SecretScanningDataSources }])
    });
    return actor;
  };
  const savedCredentials = async () => {
    const { encryptedCredentials } = state.dataSources.get(dataSource.id)!;
    if (!encryptedCredentials) return null;
    return (await bench.webhookCredentialCipher.forProject(project.projectId)).decrypt(encryptedCredentials);
  };

  return {
    ...bench,
    buildService,
    service: buildService(),
    dataSource,
    provider,
    ref: await refFor(ProjectMembershipRole.Admin),
    refFor,
    userWho,
    savedCredentials,
    savedNames: () =>
      [...state.resources.values()].filter((row) => row.dataSourceId === dataSource.id).map(({ name }) => name),
    hookedNames: () => [...provider.webhooks.values()].map(({ resourceName }) => resourceName),
    jobs: () => queue.jobs
  };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ResourcesService permissions", () => {
  const { Edit, ReadResources } = ProjectPermissionSecretScanningDataSourceActions;

  test.each<{
    method: string;
    action: ProjectPermissionSecretScanningDataSourceActions;
    call: (service: ResourcesService, ref: TDataSourceRef, resourceId: string) => Promise<unknown>;
  }>([
    { method: "listResources", action: ReadResources, call: (service, ref) => service.listResources(ref) },
    {
      method: "listResourcesWithDetails",
      action: ReadResources,
      call: (service, ref) => service.listResourcesWithDetails({ ...ref, filter: FIRST_PAGE })
    },
    {
      method: "listAvailableResources",
      action: ReadResources,
      call: (service, ref) => service.listAvailableResources(ref)
    },
    {
      method: "addResource",
      action: Edit,
      call: (service, ref) => service.addResource({ ...ref, resourceName: "acme/one" })
    },
    { method: "addAllResources", action: Edit, call: (service, ref) => service.addAllResources(ref) },
    {
      method: "removeResource",
      action: Edit,
      call: (service, ref, resourceId) => service.removeResource({ ...ref, resourceId })
    }
  ])("should let a member $method with $action and no other permission", async ({ action, call }) => {
    // Setup
    const { service, seed, dataSource, ref, userWho } = await setup();
    const { id: resourceId } = await seed.resource({ dataSourceId: dataSource.id });
    const others = Object.values(ProjectPermissionSecretScanningDataSourceActions).filter((other) => other !== action);

    // Assert
    await expect(call(service, { ...ref, actor: await userWho(...others) }, resourceId)).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    await expect(call(service, { ...ref, actor: await userWho(action) }, resourceId)).resolves.toBeDefined();
  });
});

describe("ResourcesService.listResources", () => {
  test("should list the data source's own resources, with and without their details", async () => {
    // Setup
    const { service, seed, dataSource, project, refFor } = await setup();
    const resource = await seed.resource({ dataSourceId: dataSource.id });
    await seed.locatedFinding(await seed.scan({ resourceId: resource.id }));
    await seed.resource();
    const ref = await refFor(ProjectMembershipRole.Viewer);

    // Action
    const listed = await service.listResources(ref);
    const detailed = await service.listResourcesWithDetails({ ...ref, filter: FIRST_PAGE });

    // Assert
    expect(listed).toEqual({ resources: [resource], projectId: project.projectId });
    expect(detailed).toMatchObject({
      resources: [{ id: resource.id, unresolvedFindings: 1 }],
      totalCount: 1,
      projectId: project.projectId
    });
  });

  test("should need the plan to list and add, but not to pick from the provider or remove", async () => {
    // Setup
    const { service, seed, dataSource, project, licenseService, ref, savedNames } = await setup();
    const { id: resourceId } = await seed.resource({ dataSourceId: dataSource.id });
    licenseService.setPlan(project.orgId, { secretScanning: false });

    // Assert
    await expect(service.listResources(ref)).rejects.toThrow("Failed to access Secret Scanning Resources due to plan");
    await expect(service.addAllResources(ref)).rejects.toThrow("Failed to add Secret Scanning Resources due to plan");
    await expect(service.listAvailableResources(ref)).resolves.toMatchObject({ projectId: project.projectId });
    await service.removeResource({ ...ref, resourceId });
    expect(savedNames()).toEqual([]);
  });
});

describe("ResourcesService.listAvailableResources", () => {
  test("should list what the connection can see by name, marking what the data source has", async () => {
    // Setup
    const { service, seed, dataSource, project, refFor } = await setup();
    await seed.resource({ dataSourceId: dataSource.id, externalId: "2", name: "acme/old-name" });

    // Action
    const available = await service.listAvailableResources(await refFor(ProjectMembershipRole.Viewer));

    // Assert
    expect(available).toEqual({
      resources: [
        { externalId: "1", name: "acme/one", isIncluded: false },
        { externalId: "2", name: "acme/two", isIncluded: true }
      ],
      projectId: project.projectId
    });
  });

  test("should pass on a refusal of the provider's, and name the data source for any other failure", async () => {
    // Setup
    const { service, provider, ref } = await setup({ name: "acme" });

    // Assert
    provider.failures.set("listResources", new RuleViolationError({ message: "The token expired" }));
    await expect(service.listAvailableResources(ref)).rejects.toThrow("The token expired");
    provider.failures.set("listResources", new Error("ECONNRESET"));
    await expect(service.listAvailableResources(ref)).rejects.toThrow(
      new RuleViolationError({
        message:
          'Could not list resources from GitHub for Data Source "acme". Check that its App Connection still has access, then try again.'
      })
    );
  });

  test("should ask the provider nothing for a disconnected data source", async () => {
    // Setup
    const { service, ref, provider } = await setup({ isDisconnected: true });

    // Assert
    await expect(service.listAvailableResources(ref)).rejects.toThrow("so its resources can't be listed");
    expect(provider.calls).toEqual([]);
  });

  test("should neither list nor add what the connection sees for an actor who may not use it", async () => {
    // Setup
    const { service, ref, provider, connectionAccessService, savedNames } = await setup();
    connectionAccessService.connectFailure = new PermissionDeniedError({ message: "no connect" });

    // Assert
    await expect(service.listAvailableResources(ref)).rejects.toThrow("no connect");
    await expect(service.addResource({ ...ref, resourceName: "acme/one" })).rejects.toThrow("no connect");
    await expect(service.addAllResources(ref)).rejects.toThrow("no connect");
    expect(provider.calls).toEqual([]);
    expect(savedNames()).toEqual([]);
  });
});

describe("ResourcesService.addResource", () => {
  test("should add the named resource and scan its history for the user", async () => {
    // Setup
    const { service, seed, dataSource, project, ref, savedNames, state, jobs } = await setup({ name: "acme" });
    await seed.resource({ dataSourceId: dataSource.id, externalId: "1", name: "acme/one" });

    // Action
    const added = await service.addResource({ ...ref, resourceName: "acme/two" });

    // Assert
    expect(added).toEqual({
      resources: [expect.objectContaining({ externalId: "2", name: "acme/two", dataSourceId: dataSource.id })],
      projectId: project.projectId,
      dataSourceName: "acme"
    });
    expect(savedNames()).toEqual(["acme/one", "acme/two"]);
    expect([...state.scans.values()]).toEqual([
      expect.objectContaining({
        resourceId: added.resources[0].id,
        trigger: SecretScanningScanTrigger.ResourcesAdded,
        triggeredByUserId: ref.actor.principal.id
      })
    ]);
    expect(jobs()).toHaveLength(1);
  });

  test("should add nothing when the data source has it, even under another name", async () => {
    // Setup
    const { service, seed, dataSource, ref, savedNames, jobs } = await setup();
    await seed.resource({ dataSourceId: dataSource.id, externalId: "2", name: "acme/old-name" });

    // Action
    const added = await service.addResource({ ...ref, resourceName: "acme/two" });

    // Assert
    expect(added.resources).toEqual([]);
    expect(savedNames()).toEqual(["acme/old-name"]);
    expect(jobs()).toEqual([]);
  });

  test("should refuse a name the connection can't access, and an unreadable list", async () => {
    // Setup
    const { service, provider, ref, savedNames } = await setup({ name: "acme" });

    // Assert
    await expect(service.addResource({ ...ref, resourceName: "acme/three" })).rejects.toThrow(
      `The App Connection for Data Source "acme" can't access "acme/three". Check the name, or give the connection access in GitHub.`
    );
    provider.failures.set("listResources", new Error("ECONNRESET"));
    await expect(service.addResource({ ...ref, resourceName: "acme/two" })).rejects.toThrow(
      'Could not list repositories from GitHub for Data Source "acme".'
    );
    expect(savedNames()).toEqual([]);
  });

  test("should refuse to add or remove while another change to the data source is running", async () => {
    // Setup
    const { service, seed, ref, dataSource, dataSourceMutexCache, savedNames } = await setup();
    const { id: resourceId } = await seed.resource({ dataSourceId: dataSource.id, name: "acme/zero" });

    // Assert
    await dataSourceMutexCache.runExclusive(dataSource.id, async () => {
      await expect(service.addResource({ ...ref, resourceName: "acme/one" })).rejects.toBeInstanceOf(
        StateConflictError
      );
      await expect(service.addAllResources(ref)).rejects.toBeInstanceOf(StateConflictError);
      await expect(service.removeResource({ ...ref, resourceId })).rejects.toBeInstanceOf(StateConflictError);
    });
    expect(savedNames()).toEqual(["acme/zero"]);
  });

  test("should not scan history when the data source doesn't scan new resources' history", async () => {
    // Setup
    const { service, ref, savedNames, state } = await setup({ isHistoricalScanEnabled: false });

    // Action
    await service.addAllResources(ref);

    // Assert
    expect(savedNames()).toEqual(["acme/two", "acme/one"]);
    expect(state.scans.size).toBe(0);
  });

  test("should keep the resources when their scan can't be queued", async () => {
    // Setup
    const { buildService, ref, dataSource, project, savedNames } = await setup();
    const requested: TScheduleFullScansInput[] = [];
    const service = buildService({
      scanScheduler: {
        scheduleFullScans: async (input) => {
          requested.push(input);
          throw new Error("queue is down");
        }
      }
    });

    // Action
    const { resources } = await service.addAllResources(ref);

    // Assert
    expect(resources).toHaveLength(2);
    expect(savedNames()).toHaveLength(2);
    expect(requested).toEqual([
      {
        dataSourceId: dataSource.id,
        trigger: SecretScanningScanTrigger.ResourcesAdded,
        triggeredByUserId: ref.actor.principal.id,
        addedExternalIds: ["2", "1"]
      }
    ]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "queue is down" }),
      `secretScanningV2Service: Failed to queue historical scan of added resources [dataSourceId=${dataSource.id}] [projectId=${project.projectId}]`
    );
  });
});

describe("ResourcesService.addAllResources", () => {
  test("should add only what is new and scan only that", async () => {
    // Setup
    const { service, seed, dataSource, ref, state } = await setup();
    await seed.resource({ dataSourceId: dataSource.id, externalId: "1", name: "acme/one" });

    // Action
    const { resources } = await service.addAllResources(ref);

    // Assert
    expect(resources.map(({ name }) => name)).toEqual(["acme/two"]);
    expect([...state.scans.values()].map(({ resourceId }) => resourceId)).toEqual([resources[0].id]);
  });

  test("should refuse a GitLab account, which takes projects one at a time", async () => {
    // Setup
    const { service, ref, hookedNames } = await setup({ ...GITLAB_ACCOUNT, name: "acme" });

    // Assert
    await expect(service.addAllResources(ref)).rejects.toThrow(
      `Data Source "acme" isn't scoped to a GitLab group, so projects have to be added one at a time.`
    );
    expect(hookedNames()).toEqual([]);
  });
});

describe("ResourcesService webhooks of a GitLab account", () => {
  test("should hook each project as it is added and unhook it when it is removed", async () => {
    // Setup
    const { service, ref, hookedNames, savedCredentials } = await setup(GITLAB_ACCOUNT);
    const { resources } = await service.addResource({ ...ref, resourceName: "acme/one" });

    // Assert
    expect(hookedNames()).toEqual(["acme/one"]);

    await service.addResource({ ...ref, resourceName: "acme/two" });
    expect(hookedNames()).toEqual(["acme/one", "acme/two"]);
    expect(await savedCredentials()).toMatchObject({
      projectHooks: [{ projectName: "acme/one" }, { projectName: "acme/two" }]
    });

    await service.removeResource({ ...ref, resourceId: resources[0].id });
    expect(hookedNames()).toEqual(["acme/two"]);
    expect(await savedCredentials()).toMatchObject({ projectHooks: [{ projectName: "acme/two" }] });
  });

  test("should hook nothing when neither discovery nor new commits need it", async () => {
    // Setup
    const { service, ref, hookedNames, savedCredentials } = await setup({
      ...GITLAB_ACCOUNT,
      isScanNewCommitsEnabled: false
    });

    // Action
    await service.addResource({ ...ref, resourceName: "acme/one" });

    // Assert
    expect(hookedNames()).toEqual([]);
    expect(await savedCredentials()).toBeNull();
  });

  test("should hook nothing when the key can't be read", async () => {
    // Setup
    const { service, ref, kmsDataKeyService, provider, savedNames } = await setup(GITLAB_ACCOUNT);
    vi.spyOn(kmsDataKeyService, "createCipherPairWithDataKey").mockRejectedValue(new Error("KMS is down"));

    // Assert
    await expect(service.addResource({ ...ref, resourceName: "acme/one" })).rejects.toThrow("KMS is down");
    expect(provider.webhooks.size).toBe(0);
    expect(savedNames()).toEqual([]);
  });

  test("should remove the first hook when the project can't be saved", async () => {
    // Setup
    const { buildService, ref, hookedNames, savedNames, savedCredentials } = await setup(GITLAB_ACCOUNT);
    const service = buildService({
      change: ({ resourceStore }) => {
        // eslint-disable-next-line no-param-reassign
        resourceStore.upsertMany = async () => {
          throw new Error("insert failed");
        };
      }
    });

    // Action
    const result = service.addResource({ ...ref, resourceName: "acme/one" });

    // Assert
    await expect(result).rejects.toThrow("insert failed");
    expect(hookedNames()).toEqual([]);
    expect(savedNames()).toEqual([]);
    expect(await savedCredentials()).toBeNull();
  });

  test("should drop only the new hook when a further project can't be saved", async () => {
    // Setup
    const { service, buildService, ref, hookedNames, savedNames, savedCredentials } = await setup(GITLAB_ACCOUNT);
    await service.addResource({ ...ref, resourceName: "acme/one" });
    const failing = buildService({
      change: ({ resourceStore }) => {
        // eslint-disable-next-line no-param-reassign
        resourceStore.upsertMany = async () => {
          throw new Error("insert failed");
        };
      }
    });

    // Action
    const result = failing.addResource({ ...ref, resourceName: "acme/two" });

    // Assert
    await expect(result).rejects.toThrow("insert failed");
    expect(hookedNames()).toEqual(["acme/one"]);
    expect(savedNames()).toEqual(["acme/one"]);
    expect(await savedCredentials()).toMatchObject({ projectHooks: [{ projectName: "acme/one" }] });
  });

  test("should keep the project and its hook when it can't be deleted", async () => {
    // Setup
    const { service, buildService, ref, hookedNames, savedNames, savedCredentials } = await setup(GITLAB_ACCOUNT);
    const { resources } = await service.addResource({ ...ref, resourceName: "acme/one" });
    const failing = buildService({
      change: ({ resourceStore }) => {
        // eslint-disable-next-line no-param-reassign
        resourceStore.deleteById = async () => {
          throw new Error("delete failed");
        };
      }
    });

    // Action
    const result = failing.removeResource({ ...ref, resourceId: resources[0].id });

    // Assert
    await expect(result).rejects.toThrow("delete failed");
    expect(savedNames()).toEqual(["acme/one"]);
    expect(hookedNames()).toEqual(["acme/one"]);
    expect(await savedCredentials()).toMatchObject({ projectHooks: [{ projectName: "acme/one" }] });
  });
});

describe("ResourcesService.removeResource", () => {
  test("should remove the resource with its scans, keeping a finding found elsewhere", async () => {
    // Setup
    const { service, seed, state, dataSource, project, ref } = await setup({ name: "acme" });
    const [removed, kept] = [
      await seed.resource({ dataSourceId: dataSource.id }),
      await seed.resource({ dataSourceId: dataSource.id })
    ];
    const scan = await seed.scan({ resourceId: removed.id });
    const only = await seed.locatedFinding(scan);
    const shared = await seed.locatedFinding(scan);
    await seed.location(await seed.scan({ resourceId: kept.id }), shared.id);

    // Action
    const result = await service.removeResource({ ...ref, resourceId: removed.id });

    // Assert
    expect(result).toEqual({ resource: removed, projectId: project.projectId, dataSourceName: "acme" });
    expect([...state.resources.keys()]).toEqual([kept.id]);
    expect(state.scans.has(scan.id)).toBe(false);
    expect(state.findings.has(only.id)).toBe(false);
    expect(state.findings.get(shared.id)).toMatchObject({ resourceId: kept.id });
  });

  test("should keep a finding saved after the batches when it is also found elsewhere", async () => {
    // Setup
    const { buildService, seed, state, dataSource, ref } = await setup();
    const removed = await seed.resource({ dataSourceId: dataSource.id });
    const kept = await seed.resource({ dataSourceId: dataSource.id });
    const [scan, keptScan] = [await seed.scan({ resourceId: removed.id }), await seed.scan({ resourceId: kept.id })];
    const lateIds: string[] = [];
    const service = buildService({
      beforeDelete: async () => {
        const { id } = await seed.locatedFinding(scan);
        await seed.location(keptScan, id);
        lateIds.push(id);
      }
    });

    // Action
    await service.removeResource({ ...ref, resourceId: removed.id });

    // Assert
    expect(state.resources.has(removed.id)).toBe(false);
    expect([...state.findings.values()]).toEqual([expect.objectContaining({ id: lateIds[0], resourceId: kept.id })]);
  });

  test("should have detached the findings in batches already when the last step fails", async () => {
    // Setup
    const { buildService, seed, state, dataSource, ref } = await setup();
    const { id: resourceId } = await seed.resource({ dataSourceId: dataSource.id });
    await seed.locatedFinding(await seed.scan({ resourceId }));
    const service = buildService({
      change: ({ resourceStore }) => {
        // eslint-disable-next-line no-param-reassign
        resourceStore.deleteById = async () => {
          throw new Error("delete failed");
        };
      }
    });

    // Assert
    await expect(service.removeResource({ ...ref, resourceId })).rejects.toThrow("delete failed");
    expect(state.resources.has(resourceId)).toBe(true);
    expect(state.findings.size).toBe(0);
  });

  test("should leave the hook behind when the data source is disconnected", async () => {
    // Setup
    const { service, state, dataSource, ref, provider, connectionAccessService, savedNames } =
      await setup(GITLAB_ACCOUNT);
    const { resources } = await service.addResource({ ...ref, resourceName: "acme/one" });
    state.dataSources.set(dataSource.id, { ...state.dataSources.get(dataSource.id)!, isDisconnected: true });
    connectionAccessService.revealFailure = new Error("must not be read");

    // Action
    await service.removeResource({ ...ref, resourceId: resources[0].id });

    // Assert
    expect(savedNames()).toEqual([]);
    expect(provider.webhooks.size).toBe(1);
  });

  test("should not find a resource of another data source", async () => {
    // Setup
    const { service, seed, state, dataSource, ref } = await setup();
    const { id: foreignId } = await seed.resource();
    const missingId = randomUUID();

    // Assert
    for (const resourceId of [foreignId, missingId]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(service.removeResource({ ...ref, resourceId })).rejects.toThrow(
        `Could not find Secret Scanning Resource with ID "${resourceId}" for Data Source with ID "${dataSource.id}"`
      );
    }
    expect(state.resources.has(foreignId)).toBe(true);
  });
});
