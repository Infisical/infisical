import { TActorContext } from "@app/domains/lib/actor-context";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionSecretsManagementInsightsActions,
  OrgPermissionSet,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { TInsightsServiceFactoryDep } from "@app/ee/services/insights/insights-service";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

// The insights service covers both the per-project dashboard and the org-wide aggregates, so its factory
// takes every dependency both halves need. Specs that only exercise the org-wide methods supply these
// stubs for the project-scoped half.
//
// They throw rather than return empty values on purpose: a spec that accidentally reaches a project-scoped
// code path should fail loudly instead of quietly asserting against a zero the stub invented.
const unreachable = (method: string) => (): never => {
  throw new Error(
    `insights test stub: ${method} was called, but this spec only exercises org-scoped insights. ` +
      `Provide a real dependency if the assertion under test needs it.`
  );
};

// Specs pass their own getOrgPermission, so the project-scoped one is never hit.
export const unreachableSecretsDomain = {
  getSecretsPermission: unreachable("secretsPermissionService.getSecretsPermission")
} as unknown as TInsightsServiceFactoryDep["secretsPermissionService"];

// Only carries what the insights permission checks read.
export const insightsActor = (userId: string, orgId: string) =>
  ({
    principal: { type: ActorType.USER, id: userId, authMethod: AuthMethod.EMAIL },
    org: { id: orgId, rootOrgId: orgId, parentOrgId: orgId }
  }) as unknown as TActorContext;

export const projectScopedInsightsDepStubs: Pick<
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
  // No ClickHouse, so the org-wide cards that need it refuse before reading.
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

// getSecretsUsageInsights is the only method that reads these three counts, and it has its own spec.
// The other org-wide specs supply these so an accidental call fails loudly instead of asserting
// against a zero a stub invented.
export const usageInsightsDepStubs: Pick<
  TInsightsServiceFactoryDep,
  "orgDAL" | "secretManagerIdentityCount" | "dynamicSecretLeaseDAL"
> = {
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
  }
};

// Every org-wide insight is gated on the same org read permission plus the same plan entitlement, so specs
// share one set of stubs for that gate and flip the two toggles to exercise the two rejection paths.
export const buildOrgInsightsGateStubs = () => {
  let canReadInsights = true;
  const licenseService = new FakeLicenseService();
  const setPlanHasInsights = (hasPlan: boolean) => {
    licenseService.defaultPlan = { ...licenseService.defaultPlan, secretAccessInsights: hasPlan as false };
  };
  setPlanHasInsights(true);

  const buildPermission = (canRead: boolean) =>
    Permission.fromRules<OrgPermissionSet>({
      rules: canRead
        ? [
            {
              action: OrgPermissionSecretsManagementInsightsActions.Read,
              subject: OrgPermissionSubjects.SecretsManagementInsights
            }
          ]
        : []
    });

  return {
    orgPermissionService: {
      getOrgPermission: async () => buildPermission(canReadInsights)
    } as unknown as TInsightsServiceFactoryDep["orgPermissionService"],
    secretsPermissionService: unreachableSecretsDomain,
    licenseService,
    setCanReadInsights: (canRead: boolean) => {
      canReadInsights = canRead;
    },
    setPlanHasInsights
  };
};

// getSecretsUsageInsights does not cache; getSecretsProjectWarnings does. A pass-through keyStore makes every
// read miss so each call hits the database directly.
export const passThroughKeyStore: TInsightsServiceFactoryDep["keyStore"] = {
  getItem: async () => null,
  setItemWithExpiry: async () => "OK",
  ttl: async () => -2
};
