import { createMongoAbility, MongoAbility } from "@casl/ability";
import { describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionSecretsManagementInsightsActions,
  OrgPermissionSet,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { ProjectPermissionInsightsActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { insightsServiceFactory, PROJECT_WARNINGS_CHUNK_SIZE, TInsightsServiceFactoryDep } from "./insights-service";
import { TSecretsProjectWarning } from "./insights-types";

const ORG_ID = "org-insights-chunk";
const CATALOG_SIZE = 1500;

const unreachable = (method: string) => (): never => {
  throw new Error(`insights unit test stub: ${method} was called unexpectedly`);
};

const projectScopedDepStubs: Pick<
  TInsightsServiceFactoryDep,
  | "auditLogAnalyticsService"
  | "secretRotationV2DAL"
  | "reminderDAL"
  | "folderDAL"
  | "secretV2BridgeDAL"
  | "dynamicSecretDAL"
  | "honeyTokenDAL"
  | "projectBotService"
  | "projectDAL"
  | "userDAL"
  | "kmsDataKeyService"
> = {
  auditLogAnalyticsService: {
    supportsOrgWideCounts: () => false,
    countProjectEventsByDateAndActor: unreachable("auditLogAnalyticsService.countProjectEventsByDateAndActor"),
    countProjectEventsByAuthMethod: unreachable("auditLogAnalyticsService.countProjectEventsByAuthMethod"),
    countOrgEventsByDate: unreachable("auditLogAnalyticsService.countOrgEventsByDate"),
    countOrgIdentityEventsByAuthMethod: unreachable("auditLogAnalyticsService.countOrgIdentityEventsByAuthMethod"),
    listProjectEvents: unreachable("auditLogAnalyticsService.listProjectEvents")
  },
  secretRotationV2DAL: {
    findByProjectAndDateRange: unreachable("secretRotationV2DAL.findByProjectAndDateRange"),
    findByProject: unreachable("secretRotationV2DAL.findByProject"),
    countByProject: unreachable("secretRotationV2DAL.countByProject")
  },
  reminderDAL: {
    findByProjectAndDateRange: unreachable("reminderDAL.findByProjectAndDateRange")
  },
  folderDAL: {
    findSecretPathByFolderIds: unreachable("folderDAL.findSecretPathByFolderIds"),
    countByProject: unreachable("folderDAL.countByProject")
  },
  secretV2BridgeDAL: {
    findStaleByProject: unreachable("secretV2BridgeDAL.findStaleByProject"),
    countStaleByProject: unreachable("secretV2BridgeDAL.countStaleByProject"),
    findDuplicatedSecretValues: unreachable("secretV2BridgeDAL.findDuplicatedSecretValues"),
    findDuplicatedSecretValuesInOrg: unreachable("secretV2BridgeDAL.findDuplicatedSecretValuesInOrg"),
    findSecretsWithMatchingValue: unreachable("secretV2BridgeDAL.findSecretsWithMatchingValue"),
    countByProject: unreachable("secretV2BridgeDAL.countByProject")
  },
  dynamicSecretDAL: {
    countByProject: unreachable("dynamicSecretDAL.countByProject")
  },
  honeyTokenDAL: {
    countByProjectId: unreachable("honeyTokenDAL.countByProjectId")
  },
  projectBotService: {
    getBotKey: unreachable("projectBotService.getBotKey")
  },
  projectDAL: {
    findById: unreachable("projectDAL.findById")
  },
  userDAL: {
    find: unreachable("userDAL.find")
  },
  kmsDataKeyService: {
    createCipherPairWithDataKey: unreachable("kmsDataKeyService.createCipherPairWithDataKey")
  } as never
};

const fakeProject = (index: number): TSecretsProjectWarning => ({
  projectId: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
  projectName: `project-${index}`,
  projectSlug: `project-${index}`,
  totalSecrets: 0,
  severityScore: 0,
  warnings: {
    duplicatedSecrets: 0,
    staleSecrets: 0,
    failedRotations: 0,
    failedSyncs: 0,
    orphanedLeases: 0
  }
});

const buildCatalog = (size: number) => Array.from({ length: size }, (_, index) => fakeProject(index));

const orgReadAbility = (): MongoAbility<OrgPermissionSet> =>
  createMongoAbility<OrgPermissionSet>([
    {
      action: OrgPermissionSecretsManagementInsightsActions.Read,
      subject: OrgPermissionSubjects.SecretsManagementInsights
    }
  ]);

const buildService = (catalog: TSecretsProjectWarning[]) => {
  const dalCalls: { offset: number; limit: number }[] = [];

  const service = insightsServiceFactory({
    ...projectScopedDepStubs,
    orgPermissionService: {
      getOrgPermission: async () => Permission.fromRules({ rules: orgReadAbility().rules })
    } as unknown as TInsightsServiceFactoryDep["orgPermissionService"],
    secretsPermissionService: {
      getSecretsPermission: unreachable("secretsPermissionService.getSecretsPermission")
    } as unknown as TInsightsServiceFactoryDep["secretsPermissionService"],
    licenseService: new FakeLicenseService().setPlan(ORG_ID, { secretAccessInsights: true }),
    keyStore: {
      getItem: async () => null,
      setItemWithExpiry: async () => "OK",
      ttl: async () => -2
    },
    orgDAL: {
      countSecretManagerProjectMembers: unreachable("orgDAL.countSecretManagerProjectMembers"),
      findById: unreachable("orgDAL.findById")
    },
    secretManagerIdentityCount: {
      projectsService: { listOrgProjects: unreachable("projectsService.listOrgProjects") },
      membershipService: { countIdentitiesInProjects: unreachable("membershipService.countIdentitiesInProjects") }
    },
    dynamicSecretLeaseDAL: {
      countLeasesForOrg: unreachable("dynamicSecretLeaseDAL.countLeasesForOrg")
    },
    insightsDAL: {
      findSecretCreationsByWeekForOrg: unreachable("insightsDAL.findSecretCreationsByWeekForOrg"),
      countSecretCreationsForOrg: unreachable("insightsDAL.countSecretCreationsForOrg"),
      findProjectWarningsForOrg: async (_orgId, { offset, limit }) => {
        dalCalls.push({ offset, limit });
        return {
          projects: catalog.slice(offset, offset + limit),
          totalProjects: catalog.length,
          projectsWithIssues: 0
        };
      }
    }
  });

  return { service, dalCalls };
};

const actor = (offset: number, limit: number) => ({
  actor: {
    principal: { type: ActorType.USER, id: "user-1", authMethod: AuthMethod.EMAIL },
    org: { id: ORG_ID, rootOrgId: ORG_ID, parentOrgId: ORG_ID }
  } as unknown as TActorContext,
  orgId: ORG_ID,
  offset,
  limit
});

describe("getSecretsProjects chunk pagination", () => {
  test("a page inside the first chunk fetches that chunk and slices offset + limit from it", async () => {
    const catalog = buildCatalog(CATALOG_SIZE);
    const { service, dalCalls } = buildService(catalog);
    const offset = 50;
    const limit = 20;

    const result = await service.getSecretsProjects(actor(offset, limit));

    expect(dalCalls).toEqual([{ offset: 0, limit: PROJECT_WARNINGS_CHUNK_SIZE }]);
    expect(result.offset).toBe(offset);
    expect(result.limit).toBe(limit);
    expect(result.projects).toEqual(catalog.slice(offset, offset + limit));
  });

  test("a page that spans a chunk boundary fetches both chunks and concatenates the window", async () => {
    const catalog = buildCatalog(CATALOG_SIZE);
    const { service, dalCalls } = buildService(catalog);
    const offset = PROJECT_WARNINGS_CHUNK_SIZE - 10;
    const limit = 20;

    const result = await service.getSecretsProjects(actor(offset, limit));

    expect(dalCalls).toEqual([
      { offset: 0, limit: PROJECT_WARNINGS_CHUNK_SIZE },
      { offset: PROJECT_WARNINGS_CHUNK_SIZE, limit: PROJECT_WARNINGS_CHUNK_SIZE }
    ]);
    expect(result.offset).toBe(offset);
    expect(result.limit).toBe(limit);
    expect(result.projects).toEqual(catalog.slice(offset, offset + limit));
  });

  test("a page that starts on the second chunk fetches only that chunk", async () => {
    const catalog = buildCatalog(CATALOG_SIZE);
    const { service, dalCalls } = buildService(catalog);
    const offset = PROJECT_WARNINGS_CHUNK_SIZE;
    const limit = 20;

    const result = await service.getSecretsProjects(actor(offset, limit));

    expect(dalCalls).toEqual([{ offset: PROJECT_WARNINGS_CHUNK_SIZE, limit: PROJECT_WARNINGS_CHUNK_SIZE }]);
    expect(result.offset).toBe(offset);
    expect(result.limit).toBe(limit);
    expect(result.projects).toEqual(catalog.slice(offset, offset + limit));
  });
});

describe("project access insights audit log counts", () => {
  const PROJECT_ID = "project-insights-store";
  const today = new Date().toISOString().slice(0, 10);

  const projectActor = {
    principal: { type: ActorType.USER, id: "user-1", authMethod: AuthMethod.EMAIL },
    org: { id: ORG_ID, rootOrgId: ORG_ID, parentOrgId: ORG_ID }
  } as unknown as TActorContext;

  const buildProjectService = () => {
    const volumeRows = [
      { date: today, actor: ActorType.USER, actorMetadata: { userId: "user-1", email: "ada@example.com" }, count: 2 },
      { date: today, actor: ActorType.IDENTITY, actorMetadata: { identityId: "identity-1", name: "ci-bot" }, count: 4 }
    ];
    const authMethodRows = [
      { actor: ActorType.IDENTITY, actorMetadata: { authMethod: IdentityAuthMethod.UNIVERSAL_AUTH }, count: 4 },
      { actor: ActorType.USER, actorMetadata: { authMethod: AuthMethod.EMAIL }, count: 2 }
    ];
    const auditLogAnalyticsService = {
      ...projectScopedDepStubs.auditLogAnalyticsService,
      countProjectEventsByDateAndActor: vi.fn(async () => volumeRows),
      countProjectEventsByAuthMethod: vi.fn(async () => authMethodRows)
    };

    const service = insightsServiceFactory({
      ...projectScopedDepStubs,
      auditLogAnalyticsService,
      userDAL: {
        find: async () => [{ id: "user-1", firstName: "Ada", lastName: "Lovelace" }]
      } as unknown as TInsightsServiceFactoryDep["userDAL"],
      secretsPermissionService: {
        getSecretsPermission: async () => ({
          permission: Permission.fromRules({
            rules: [{ action: ProjectPermissionInsightsActions.Read, subject: ProjectPermissionSub.Insights }]
          })
        })
      } as unknown as TInsightsServiceFactoryDep["secretsPermissionService"],
      orgPermissionService: {
        getOrgPermission: unreachable("orgPermissionService.getOrgPermission")
      } as unknown as TInsightsServiceFactoryDep["orgPermissionService"],
      licenseService: new FakeLicenseService().setPlan(ORG_ID, { secretAccessInsights: true }),
      keyStore: {
        getItem: async () => null,
        setItemWithExpiry: async () => "OK",
        ttl: async () => -2
      },
      orgDAL: {
        countSecretManagerProjectMembers: unreachable("orgDAL.countSecretManagerProjectMembers"),
        findById: unreachable("orgDAL.findById")
      },
      secretManagerIdentityCount: {
        projectsService: { listOrgProjects: unreachable("projectsService.listOrgProjects") },
        membershipService: { countIdentitiesInProjects: unreachable("membershipService.countIdentitiesInProjects") }
      },
      dynamicSecretLeaseDAL: {
        countLeasesForOrg: unreachable("dynamicSecretLeaseDAL.countLeasesForOrg")
      },
      insightsDAL: {
        findSecretCreationsByWeekForOrg: unreachable("insightsDAL.findSecretCreationsByWeekForOrg"),
        countSecretCreationsForOrg: unreachable("insightsDAL.countSecretCreationsForOrg"),
        findProjectWarningsForOrg: unreachable("insightsDAL.findProjectWarningsForOrg")
      }
    });

    return { service, auditLogAnalyticsService };
  };

  test("reads the counts through audit log analytics and labels actors and auth methods", async () => {
    const { service, auditLogAnalyticsService } = buildProjectService();

    const volume = await service.getAccessVolume({ projectId: PROJECT_ID }, projectActor);
    const { methods } = await service.getAuthMethodDistribution({ projectId: PROJECT_ID, days: 30 }, projectActor);

    expect(auditLogAnalyticsService.countProjectEventsByDateAndActor).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG_ID, projectId: PROJECT_ID })
    );
    expect(auditLogAnalyticsService.countProjectEventsByAuthMethod).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG_ID, projectId: PROJECT_ID })
    );

    expect(volume.days.find((day) => day.date === today)).toEqual({
      date: today,
      total: 6,
      actors: [
        { name: "ci-bot", type: ActorType.IDENTITY, count: 4 },
        { name: "Ada Lovelace", type: ActorType.USER, count: 2 }
      ]
    });
    expect(methods).toEqual([
      { method: "Universal Auth", count: 4 },
      { method: "Email", count: 2 }
    ]);
  });
});
