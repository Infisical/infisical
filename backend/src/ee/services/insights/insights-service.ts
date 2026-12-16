// import geoip from "geoip-lite";
import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionSecretsManagementInsightsActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionHoneyTokenActions,
  ProjectPermissionInsightsActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TClickHouseAuditLogDALFactory } from "@app/ee/services/audit-log/audit-log-clickhouse-dal";
import { TAuditLogDALFactory } from "@app/ee/services/audit-log/audit-log-dal";
import { TDynamicSecretLeaseDALFactory } from "@app/ee/services/dynamic-secret-lease/dynamic-secret-lease-dal";
import { TDynamicSecretDALFactory } from "@app/ee/services/dynamic-secret/dynamic-secret-dal";
import { THoneyTokenDALFactory } from "@app/ee/services/honey-token/honey-token-dal";
import { TSecretClassificationDALFactory } from "@app/ee/services/secret-classification/secret-classification-dal";
import { TSecretRotationV2DALFactory } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-dal";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { getCacheTtl, withCache } from "@app/lib/cache/with-cache";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TIdentityOrgDALFactory } from "@app/services/identity/identity-org-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectBotServiceFactory } from "@app/services/project-bot/project-bot-service";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TReminderDALFactory } from "@app/services/reminder/reminder-dal";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { createOrgSecretBlindIndexer } from "@app/services/secret-v2-bridge/secret-blind-index-fns";
import { containsSecretReference } from "@app/services/secret-v2-bridge/secret-reference-fns";
import { TSecretV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-v2-bridge-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TInsightsDALFactory } from "./insights-dal";
import {
  addAccessVolumeEntry,
  buildAccessVolumeDayBuckets,
  buildAccessVolumeWindow,
  buildStaticSecretUsageWindow,
  collapseAccessVolumeDays,
  resolveUserDisplayNames,
  reviveDates,
  SECRET_TYPE_ROTATION_MAP,
  STALE_SECRET_THRESHOLD_DAYS,
  toUtcDateString,
  VALUE_EVENT_TYPES
} from "./insights-fns";
import {
  TGetAccessVolumeDTO,
  TGetAuthMethodDistributionDTO,
  TGetInsightsCalendarDTO,
  TGetInsightsCountsDTO,
  TGetInsightsSummaryDTO,
  TGetOrgSecretsDuplicationDTO,
  TGetSecretsDuplicationDTO,
  TGetSecretsProjectWarningsDTO,
  TOrgAccessVolume,
  TOrgAuthMethodDistribution,
  TOrgInsightsDTO,
  TSearchOrgSecretsByValueDTO,
  TSecretsProjectWarnings,
  TSecretsUsageInsights,
  TSecretTypes,
  TStaticSecretsUsage
} from "./insights-types";

export type TInsightsServiceFactoryDep = {
  orgPermissionService: TOrgPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  licenseService: TLicenseService;
  auditLogDAL: Pick<TAuditLogDALFactory, "countByDateAndActor" | "countByAuthMethod">;
  clickhouseAuditLogDAL?: Pick<
    TClickHouseAuditLogDALFactory,
    | "countByDateForOrg"
    | "countByIdentityAuthMethodForOrg"
    | "countByDateAndActorForProject"
    | "countByAuthMethodForProject"
  >;
  secretRotationV2DAL: Pick<
    TSecretRotationV2DALFactory,
    "findByProjectAndDateRange" | "findByProject" | "countByProject"
  >;
  reminderDAL: Pick<TReminderDALFactory, "findByProjectAndDateRange">;
  folderDAL: Pick<TSecretFolderDALFactory, "findSecretPathByFolderIds" | "countByProject">;
  secretV2BridgeDAL: Pick<
    TSecretV2BridgeDALFactory,
    | "findStaleByProject"
    | "countStaleByProject"
    | "findDuplicatedSecretValues"
    | "findDuplicatedSecretValuesInOrg"
    | "findSecretsWithMatchingValue"
    | "countByProject"
  >;
  dynamicSecretDAL: Pick<TDynamicSecretDALFactory, "countByProject">;
  honeyTokenDAL: Pick<THoneyTokenDALFactory, "countByProjectId">;
  projectBotService: Pick<TProjectBotServiceFactory, "getBotKey">;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  userDAL: Pick<TUserDALFactory, "find">;
  kmsDataKeyService: TKmsDataKeyService;
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiry" | "getItem" | "ttl">;
  orgDAL: Pick<TOrgDALFactory, "countSecretManagerProjectMembers" | "findById">;
  identityOrgMembershipDAL: Pick<TIdentityOrgDALFactory, "countSecretManagerProjectIdentities">;
  dynamicSecretLeaseDAL: Pick<TDynamicSecretLeaseDALFactory, "countLeasesForOrg">;
  insightsDAL: Pick<
    TInsightsDALFactory,
    "findProjectWarningsForOrg" | "findSecretCreationsByWeekForOrg" | "countSecretCreationsForOrg"
  >;
  secretClassificationDAL: Pick<TSecretClassificationDALFactory, "countByTypeForOrg">;
};

export type TInsightsServiceFactory = ReturnType<typeof insightsServiceFactory>;

// Both halves of the product (the per-project dashboard and the org-wide aggregates) are gated on the
// same entitlement, so the check and its message live in one place.
const assertInsightsPlanEnabled = async (
  licenseService: TInsightsServiceFactoryDep["licenseService"],
  orgId: string
) => {
  const plan = await licenseService.getPlan(orgId);
  if (!plan.has(PlanFeature.SecretAccessInsights)) {
    throw new BadRequestError({
      message: "Failed to access insights due to plan restriction. Upgrade your plan to access insights."
    });
  }
};

export const checkInsightsPermission = async (
  secretsPermissionService: TSecretsPermissionService,
  licenseService: TInsightsServiceFactoryDep["licenseService"],
  projectId: string,
  actor: TActorContext
) => {
  await assertInsightsPlanEnabled(licenseService, actor.org.id);

  const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

  permission.assert({ action: ProjectPermissionInsightsActions.Read, subject: ProjectPermissionSub.Insights });

  return { permission };
};

export const PROJECT_WARNINGS_CHUNK_SIZE = 1000;

// One value genuinely can sit in thousands of places in a large org, and the caller is chasing a
// leak rather than paginating, so the answer is bounded and the client says when it was cut off.
const SECRET_VALUE_SEARCH_LIMIT = 1000;

export const insightsServiceFactory = ({
  orgPermissionService,
  secretsPermissionService,
  licenseService,
  auditLogDAL,
  clickhouseAuditLogDAL,
  secretRotationV2DAL,
  reminderDAL,
  folderDAL,
  secretV2BridgeDAL,
  dynamicSecretDAL,
  honeyTokenDAL,
  projectBotService,
  projectDAL,
  userDAL,
  kmsDataKeyService,
  keyStore,
  orgDAL,
  identityOrgMembershipDAL,
  dynamicSecretLeaseDAL,
  insightsDAL,
  secretClassificationDAL
}: TInsightsServiceFactoryDep) => {
  // Gate for every org-wide aggregate: an org-level insights permission plus the insights entitlement.
  const assertOrgInsightsRead = async (
    { actor, orgId }: TOrgInsightsDTO,
    action = OrgPermissionSecretsManagementInsightsActions.Read
  ) => {
    const permission = await orgPermissionService.getOrgPermission({ actor, orgId });

    permission.assert({ action, subject: OrgPermissionSubjects.SecretsManagementInsights });

    await assertInsightsPlanEnabled(licenseService, orgId);
  };

  const fetchReminders = async (projectId: string, startDate: Date, endDate: Date) => {
    const rawReminders = await reminderDAL.findByProjectAndDateRange({ projectId, startDate, endDate });
    if (!rawReminders.length) return [];

    const folderIds = [...new Set(rawReminders.map((r) => r.folderId))];
    const foldersWithPath = await folderDAL.findSecretPathByFolderIds(projectId, folderIds);
    const folderRecord: Record<string, string> = {};
    foldersWithPath.forEach((folder) => {
      if (folder) folderRecord[folder.id] = folder.path;
    });

    return rawReminders.map((r) => ({
      id: r.id,
      secretId: r.secretId ?? null,
      secretKey: r.secretKey,
      nextReminderDate: r.nextReminderDate,
      message: r.message ?? null,
      environment: r.envSlug,
      secretPath: folderRecord[r.folderId] ?? "/",
      repeatDays: r.repeatDays ?? null
    }));
  };

  const getCalendar = async (dto: TGetInsightsCalendarDTO, actorDto: TActorContext) => {
    await checkInsightsPermission(secretsPermissionService, licenseService, dto.projectId, actorDto);

    const cacheKey = KeyStorePrefixes.InsightsCache(dto.projectId, `calendar:${dto.year}-${dto.month}`);
    return withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsCacheInSeconds,
      fetcher: async () => {
        const { shouldUseSecretV2Bridge } = await projectBotService.getBotKey(dto.projectId);
        if (!shouldUseSecretV2Bridge) throw new BadRequestError({ message: "Project version not supported" });

        // Pad by 1 day on each side so events near month boundaries are captured
        // regardless of the caller's timezone offset from UTC.
        const startDate = new Date(Date.UTC(dto.year, dto.month - 1, 0));
        const endDate = new Date(Date.UTC(dto.year, dto.month, 1, 23, 59, 59, 999));

        const [rotations, reminders] = await Promise.all([
          secretRotationV2DAL.findByProjectAndDateRange({ projectId: dto.projectId, startDate, endDate }),
          fetchReminders(dto.projectId, startDate, endDate)
        ]);

        return {
          rotations: rotations.map((r) => ({
            id: r.id,
            name: r.name,
            type: r.type,
            nextRotationAt: r.nextRotationAt ?? null,
            environment: r.environment.slug,
            secretPath: r.folder.path,
            secretKeys: r.secretKeys,
            rotationInterval: r.rotationInterval,
            rotationStatus: r.rotationStatus,
            isAutoRotationEnabled: r.isAutoRotationEnabled
          })),
          reminders
        };
      },
      reviver: (parsed) => {
        reviveDates(parsed.rotations, "nextRotationAt");
        reviveDates(parsed.reminders, "nextReminderDate");
      }
    });
  };

  // With ClickHouse audit logging on, new audit logs are written only to ClickHouse, so the project
  // cards must read from there or they show nothing that happened after the switch.
  const $getClickHouseAuditLogDAL = () =>
    getConfig().CLICKHOUSE_AUDIT_LOG_ENABLED && clickhouseAuditLogDAL ? clickhouseAuditLogDAL : undefined;

  const getAccessVolume = async (dto: TGetAccessVolumeDTO, actorDto: TActorContext) => {
    await checkInsightsPermission(secretsPermissionService, licenseService, dto.projectId, actorDto);

    const clickhouseDAL = $getClickHouseAuditLogDAL();
    const cacheKey = KeyStorePrefixes.InsightsCache(dto.projectId, "access-volume");
    return withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsCacheInSeconds,
      fetcher: async () => {
        const { dates, startDate, endDate } = buildAccessVolumeWindow();

        const countQuery = {
          orgId: actorDto.org.id,
          projectId: dto.projectId,
          eventTypes: VALUE_EVENT_TYPES,
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString()
        };
        const rows = clickhouseDAL
          ? await clickhouseDAL.countByDateAndActorForProject(countQuery)
          : await auditLogDAL.countByDateAndActor(countQuery);

        const userNameMap = await resolveUserDisplayNames(userDAL, [
          ...new Set(
            rows
              .filter((r) => r.actor === ActorType.USER)
              .map((r) => (r.actorMetadata as Record<string, string> | null)?.userId)
              .filter(Boolean) as string[]
          )
        ]);

        const dayMap = buildAccessVolumeDayBuckets(dates);

        rows.forEach((row) => {
          const actorMeta = row.actorMetadata as Record<string, string> | null;
          let actorName: string;
          if (row.actor === ActorType.USER && actorMeta?.userId) {
            actorName = userNameMap.get(actorMeta.userId) || actorMeta.email || actorMeta.username || "Unknown";
          } else if (row.actor === ActorType.USER) {
            actorName = actorMeta?.email || actorMeta?.username || "Unknown";
          } else {
            actorName = actorMeta?.name || actorMeta?.identityId || "Unknown";
          }

          addAccessVolumeEntry(dayMap, {
            date: typeof row.date === "string" ? row.date : new Date(row.date).toISOString().slice(0, 10),
            type: row.actor,
            name: actorName,
            count: row.count
          });
        });

        return { days: collapseAccessVolumeDays(dayMap) };
      }
    });
  };

  const getAuthMethodDistribution = async (dto: TGetAuthMethodDistributionDTO, actorDto: TActorContext) => {
    await checkInsightsPermission(secretsPermissionService, licenseService, dto.projectId, actorDto);

    const clickhouseDAL = $getClickHouseAuditLogDAL();
    const cacheKey = KeyStorePrefixes.InsightsCache(dto.projectId, `auth-methods:${dto.days}`);
    return withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsCacheInSeconds,
      fetcher: async () => {
        const endDate = new Date();
        const startDate = new Date();
        startDate.setUTCDate(startDate.getUTCDate() - dto.days);

        const countQuery = {
          orgId: actorDto.org.id,
          projectId: dto.projectId,
          eventTypes: VALUE_EVENT_TYPES,
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString()
        };
        const authRows = clickhouseDAL
          ? await clickhouseDAL.countByAuthMethodForProject(countQuery)
          : await auditLogDAL.countByAuthMethod(countQuery);

        const methodCounts = new Map<string, number>();

        const authMethodLabels: Record<string, string> = {
          email: "Email",
          google: "Google",
          github: "GitHub",
          gitlab: "GitLab",
          "okta-saml": "Okta SAML",
          "azure-saml": "Azure SAML",
          "jumpcloud-saml": "JumpCloud SAML",
          "google-saml": "Google SAML",
          "keycloak-saml": "Keycloak SAML",
          "auth0-saml": "Auth0 SAML",
          ldap: "LDAP",
          oidc: "OIDC"
        };

        const identityAuthMethodLabels: Record<IdentityAuthMethod, string> = {
          [IdentityAuthMethod.UNIVERSAL_AUTH]: "Universal Auth",
          [IdentityAuthMethod.TOKEN_AUTH]: "Token Auth",
          [IdentityAuthMethod.KUBERNETES_AUTH]: "Kubernetes",
          [IdentityAuthMethod.GCP_AUTH]: "GCP Auth",
          [IdentityAuthMethod.AWS_AUTH]: "AWS Auth",
          [IdentityAuthMethod.AZURE_AUTH]: "Azure Auth",
          [IdentityAuthMethod.OIDC_AUTH]: "OIDC",
          [IdentityAuthMethod.JWT_AUTH]: "JWT Auth",
          [IdentityAuthMethod.LDAP_AUTH]: "LDAP Auth",
          [IdentityAuthMethod.ALICLOUD_AUTH]: "AliCloud Auth",
          [IdentityAuthMethod.TLS_CERT_AUTH]: "TLS Certificate",
          [IdentityAuthMethod.OCI_AUTH]: "OCI Auth",
          [IdentityAuthMethod.SPIFFE_AUTH]: "SPIFFE Auth"
        };

        authRows.forEach((row) => {
          const actorMeta = row.actorMetadata as Record<string, unknown> | null;
          let method = "Unknown";

          if (row.actor === "user") {
            const raw = (actorMeta?.authMethod as string) || "Unknown";
            method = authMethodLabels[raw] || raw;
          } else if (row.actor === "identity") {
            const identityAuth = actorMeta?.authMethod as IdentityAuthMethod | undefined;
            method = identityAuth ? identityAuthMethodLabels[identityAuth] || identityAuth : "Unknown";
          } else if (row.actor === "service") {
            method = "Service Token";
          } else {
            method = row.actor;
          }

          methodCounts.set(method, (methodCounts.get(method) || 0) + (row.count || 0));
        });

        const methods = Array.from(methodCounts.entries())
          .map(([method, count]) => ({ method, count }))
          .sort((a, b) => b.count - a.count);

        return { methods };
      }
    });
  };

  const getSummary = async (dto: TGetInsightsSummaryDTO, actorDto: TActorContext) => {
    await checkInsightsPermission(secretsPermissionService, licenseService, dto.projectId, actorDto);

    const cacheKey = KeyStorePrefixes.InsightsCache(
      dto.projectId,
      `summary:${dto.staleSecretsOffset ?? 0}:${dto.staleSecretsLimit ?? 50}`
    );
    return withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsCacheInSeconds,
      fetcher: async () => {
        const { shouldUseSecretV2Bridge } = await projectBotService.getBotKey(dto.projectId);
        if (!shouldUseSecretV2Bridge) throw new BadRequestError({ message: "Project version not supported" });

        const now = new Date();
        const in7Days = new Date(now);
        in7Days.setDate(now.getDate() + 7);
        const lookback90Days = new Date(now);
        lookback90Days.setDate(now.getDate() - STALE_SECRET_THRESHOLD_DAYS);
        const staleThreshold = lookback90Days;

        // Fetch upcoming rotations (by date range) and all failed rotations (no date filter) in parallel
        // Use 90-day lookback to capture overdue items without unbounded historical queries
        const [upcomingRotationsRaw, allProjectRotations, reminders] = await Promise.all([
          secretRotationV2DAL.findByProjectAndDateRange({
            projectId: dto.projectId,
            startDate: lookback90Days,
            endDate: in7Days
          }),
          secretRotationV2DAL.findByProject(dto.projectId),
          fetchReminders(dto.projectId, lookback90Days, in7Days)
        ]);

        const mapRotation = (r: (typeof allProjectRotations)[number]) => ({
          name: r.name,
          environment: r.environment.slug,
          secretPath: r.folder.path,
          nextRotationAt: r.nextRotationAt ?? null,
          rotationStatus: r.rotationStatus
        });

        const mapReminder = (r: (typeof reminders)[number]) => ({
          secretKey: r.secretKey,
          environment: r.environment,
          secretPath: r.secretPath,
          nextReminderDate: r.nextReminderDate
        });

        const upcomingRotations = upcomingRotationsRaw.map(mapRotation);

        const failedRotations = allProjectRotations.filter((r) => r.rotationStatus === "failed").map(mapRotation);
        const upcomingReminders = reminders.filter((r) => new Date(r.nextReminderDate) >= now).map(mapReminder);
        const overdueReminders = reminders.filter((r) => new Date(r.nextReminderDate) < now).map(mapReminder);

        const [rawStaleSecrets, totalStaleCount] = await Promise.all([
          secretV2BridgeDAL.findStaleByProject(dto.projectId, staleThreshold, {
            offset: dto.staleSecretsOffset ?? 0,
            limit: dto.staleSecretsLimit ?? 50
          }),
          secretV2BridgeDAL.countStaleByProject(dto.projectId, staleThreshold)
        ]);

        // Resolve folder paths for stale secrets
        const staleFolderIds = [...new Set(rawStaleSecrets.map((s) => s.folderId))];
        const staleFolders = staleFolderIds.length
          ? await folderDAL.findSecretPathByFolderIds(dto.projectId, staleFolderIds)
          : [];
        const staleFolderMap: Record<string, string> = {};
        staleFolders.forEach((f) => {
          if (f) staleFolderMap[f.id] = f.path;
        });

        const staleSecrets = rawStaleSecrets.map((s) => ({
          key: s.key,
          environment: s.environment,
          secretPath: staleFolderMap[s.folderId] ?? "/",
          updatedAt: s.updatedAt
        }));

        return {
          upcomingRotations,
          failedRotations,
          upcomingReminders,
          overdueReminders,
          staleSecrets,
          totalStaleCount
        };
      },
      reviver: (parsed) => {
        reviveDates(parsed.upcomingRotations, "nextRotationAt");
        reviveDates(parsed.failedRotations, "nextRotationAt");
        reviveDates(parsed.upcomingReminders, "nextReminderDate");
        reviveDates(parsed.overdueReminders, "nextReminderDate");
        reviveDates(parsed.staleSecrets, "updatedAt");
      }
    });
  };

  // The org-wide view of the same question the project card answers. The groups name every project
  // a value lives in, so this needs SearchAllSecretValues rather than the page's plain read, and
  // there is no per-project filter: holding it is the grant to see across projects.
  const getOrgSecretsDuplication = async (dto: TGetOrgSecretsDuplicationDTO) => {
    await assertOrgInsightsRead(dto, OrgPermissionSecretsManagementInsightsActions.SearchAllSecretValues);

    const org = await orgDAL.findById(dto.orgId);
    if (!org) throw new NotFoundError({ message: `Organization with ID '${dto.orgId}' not found` });

    // Org-scoped digests only exist once the backfill has run, so an empty answer before then would
    // read as "no duplicates" when it means "nothing has been indexed".
    if (!org.orgWideSecretValueTrackingEnabled) {
      return { result: { orgWideSecretValueTrackingEnabled: false as const, groups: [] } };
    }

    const cacheKey = KeyStorePrefixes.InsightsCache(dto.orgId, "org-secrets-duplication");
    const result = await withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsDuplicationCacheInSeconds,
      fetcher: async () => {
        const rawGroups = await secretV2BridgeDAL.findDuplicatedSecretValuesInOrg(dto.orgId);
        if (!rawGroups.length) return { orgWideSecretValueTrackingEnabled: true as const, groups: [] };

        // One decryptor per project rather than per group: the value is encrypted under the owning
        // project's data key, and resolving that key can reach an external KMS.
        const decryptors = new Map<string, (input: { cipherTextBlob: Buffer }) => Buffer>();
        const $decryptorFor = async (projectId: string) => {
          const cached = decryptors.get(projectId);
          if (cached) return cached;
          const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
            type: KmsDataKey.SecretManager,
            projectId
          });
          decryptors.set(projectId, decryptor);
          return decryptor;
        };

        const filteredGroups: typeof rawGroups = [];
        for await (const group of rawGroups) {
          const first = group.secrets[0];
          if (!first) continue;
          if (!first.encryptedValue) {
            filteredGroups.push(group);
            continue;
          }
          const decryptor = await $decryptorFor(first.projectId);
          const value = decryptor({ cipherTextBlob: first.encryptedValue }).toString();
          if (!containsSecretReference(value)) filteredGroups.push(group);
        }

        // Paths resolve per project, since a folder id only means something inside its own project.
        const folderIdsByProject = new Map<string, Set<string>>();
        filteredGroups.forEach((group) =>
          group.secrets.forEach((secret) => {
            const forProject = folderIdsByProject.get(secret.projectId) ?? new Set<string>();
            forProject.add(secret.folderId);
            folderIdsByProject.set(secret.projectId, forProject);
          })
        );

        const pathByFolderId = new Map<string, string>();
        await Promise.all(
          [...folderIdsByProject].map(async ([projectId, folderIds]) => {
            const folders = await folderDAL.findSecretPathByFolderIds(projectId, [...folderIds]);
            folders.forEach((folder) => {
              if (folder) pathByFolderId.set(folder.id, folder.path);
            });
          })
        );

        const groups = filteredGroups
          .map((group) => ({
            projectCount: new Set(group.secrets.map((secret) => secret.projectId)).size,
            locationCount: new Set(
              group.secrets.map(
                (secret) => `${secret.projectId}:${secret.environment}:${pathByFolderId.get(secret.folderId) ?? "/"}`
              )
            ).size,
            secrets: group.secrets.map((secret) => ({
              key: secret.key,
              projectId: secret.projectId,
              projectName: secret.projectName,
              environment: { name: secret.environmentName, slug: secret.environment },
              secretPath: pathByFolderId.get(secret.folderId) ?? "/"
            }))
          }))
          // Blast radius first: a value in three projects needs three teams to agree a rotation
          // window, which is a different problem from three copies inside one project.
          .sort((a, b) => b.projectCount - a.projectCount || b.locationCount - a.locationCount);

        return { orgWideSecretValueTrackingEnabled: true as const, groups };
      }
    });

    const remainingTTL = await getCacheTtl(keyStore, cacheKey);

    return { result, remainingTTL };
  };

  // Answers "is this value in use anywhere", the question someone asks when they learn a value is
  // compromised. The caller supplies the value, so nothing here reveals a value that was not already
  // known; what it reveals is the locations, in every project of the org. That is exactly what Search
  // All Secret Values grants, so it is the only way in: a narrower per-project filter would have to
  // honour every environment, path, name and tag condition a role can carry, and still leak through
  // timing whatever it filtered out after the query.
  const searchOrgSecretsByValue = async ({ secretValue, ...dto }: TSearchOrgSecretsByValueDTO) => {
    await assertOrgInsightsRead(dto, OrgPermissionSecretsManagementInsightsActions.SearchAllSecretValues);

    const org = await orgDAL.findById(dto.orgId);
    if (!org) throw new NotFoundError({ message: `Organization with ID '${dto.orgId}' not found` });

    // A partial index answering "this value is used nowhere" is the wrong answer to give someone
    // chasing a leaked credential.
    if (!org.orgWideSecretValueTrackingEnabled) {
      throw new BadRequestError({
        message:
          "Enable org-wide secret value tracking for this organization before searching for a secret by its value"
      });
    }

    // Every project in an org shares the org data key, so one digest answers for all of them.
    const { generateOrgLevelBlindIndex } = await createOrgSecretBlindIndexer({ orgId: dto.orgId, kmsDataKeyService });
    const secretValueDigest = await generateOrgLevelBlindIndex(Buffer.from(secretValue));

    const matches = await secretV2BridgeDAL.findSecretsWithMatchingValue({
      orgId: dto.orgId,
      secretValueDigest,
      limit: SECRET_VALUE_SEARCH_LIMIT
    });
    if (!matches.length) return [];

    const pathByFolderId = new Map<string, string>();
    await Promise.all(
      [...new Set(matches.map((match) => match.projectId))].map(async (projectId) => {
        const folderIds = [...new Set(matches.filter((m) => m.projectId === projectId).map((m) => m.folderId))];
        const folders = await folderDAL.findSecretPathByFolderIds(projectId, folderIds);
        folders.forEach((folder) => {
          if (folder) pathByFolderId.set(folder.id, folder.path);
        });
      })
    );

    return matches.map((match) => ({
      key: match.key,
      projectId: match.projectId,
      projectName: match.projectName,
      environment: { name: match.environmentName, slug: match.environment },
      secretPath: pathByFolderId.get(match.folderId) ?? "/"
    }));
  };

  const getSecretsDuplication = async (dto: TGetSecretsDuplicationDTO, actorDto: TActorContext) => {
    await checkInsightsPermission(secretsPermissionService, licenseService, dto.projectId, actorDto);

    const cacheKey = KeyStorePrefixes.InsightsCache(dto.projectId, "secrets-duplication");

    const project = await projectDAL.findById(dto.projectId);

    if (!project.secretBlindIndexEnabled) {
      return {
        result: {
          secretBlindIndexEnabled: false,
          groups: []
        }
      };
    }

    const result = await withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsDuplicationCacheInSeconds,
      fetcher: async () => {
        const rawGroups = await secretV2BridgeDAL.findDuplicatedSecretValues(dto.projectId);

        const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
          type: KmsDataKey.SecretManager,
          projectId: dto.projectId
        });

        const filteredGroups = rawGroups.filter((g) => {
          if (!g.secrets.length) return false;
          const firstSecret = g.secrets[0];
          if (!firstSecret.encryptedValue) return true;
          const decryptedValue = secretManagerDecryptor({ cipherTextBlob: firstSecret.encryptedValue }).toString();
          return !containsSecretReference(decryptedValue);
        });

        const folderIds = [...new Set(filteredGroups.flatMap((g) => g.secrets.map((s) => s.folderId)))];
        const foldersWithPath = folderIds.length
          ? await folderDAL.findSecretPathByFolderIds(dto.projectId, folderIds)
          : [];
        const folderRecord: Record<string, string> = {};
        foldersWithPath.forEach((f) => {
          if (f) folderRecord[f.id] = f.path;
        });

        const groups = filteredGroups.map((g) => ({
          secrets: g.secrets.map((s) => ({
            key: s.key,
            environment: {
              name: s.environmentName,
              slug: s.environment
            },
            secretPath: folderRecord[s.folderId] ?? "/"
          }))
        }));

        return { secretBlindIndexEnabled: true as const, groups };
      }
    });

    const remainingTTL = await getCacheTtl(keyStore, cacheKey);

    return { result, remainingTTL };
  };

  const getCounts = async (dto: TGetInsightsCountsDTO, actorDto: TActorContext) => {
    const { permission } = await checkInsightsPermission(
      secretsPermissionService,
      licenseService,
      dto.projectId,
      actorDto
    );

    const cacheKey = KeyStorePrefixes.InsightsCache(dto.projectId, "counts");
    const counts = await withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsCacheInSeconds,
      fetcher: async () => {
        const { shouldUseSecretV2Bridge } = await projectBotService.getBotKey(dto.projectId);
        if (!shouldUseSecretV2Bridge) throw new BadRequestError({ message: "Project version not supported" });

        // Honey tokens are a separately licensed feature; return null when unavailable so the UI hides the stat.
        const plan = await licenseService.getPlan(actorDto.org.id);

        const [secretCount, folderCount, dynamicSecretCount, secretRotationCount, honeyTokenCount] = await Promise.all([
          secretV2BridgeDAL.countByProject(dto.projectId),
          folderDAL.countByProject(dto.projectId),
          dynamicSecretDAL.countByProject(dto.projectId),
          secretRotationV2DAL.countByProject(dto.projectId),
          plan.has(PlanFeature.HoneyTokens) ? honeyTokenDAL.countByProjectId(dto.projectId) : Promise.resolve(null)
        ]);

        return {
          secretCount,
          folderCount,
          dynamicSecretCount,
          secretRotationCount,
          honeyTokenCount
        };
      }
    });

    // Honey-token presence is sensitive (concealment is the feature) and is gated on HoneyTokens.Read
    // everywhere else, so strip the count for callers lacking that permission. Applied outside withCache
    // so the project-scoped cache key stays permission-independent.
    const canReadHoneyTokens = permission.can({
      action: ProjectPermissionHoneyTokenActions.Read,
      subject: ProjectPermissionSub.HoneyTokens
    });

    return {
      ...counts,
      honeyTokenCount: canReadHoneyTokens ? counts.honeyTokenCount : null
    };
  };

  const getSecretsUsageInsights = async (dto: TOrgInsightsDTO): Promise<TSecretsUsageInsights> => {
    await assertOrgInsightsRead(dto);

    const [activeLeases, users, identities] = await Promise.all([
      dynamicSecretLeaseDAL.countLeasesForOrg(dto.orgId),
      orgDAL.countSecretManagerProjectMembers(dto.orgId),
      identityOrgMembershipDAL.countSecretManagerProjectIdentities(dto.orgId)
    ]);

    return { activeLeases, users, identities };
  };

  const $getProjectWarningsChunk = async (orgId: string, chunkIndex: number) => {
    const cacheKey = KeyStorePrefixes.InsightsCache(orgId, `project-warnings:chunk:${chunkIndex}`);

    return withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsOrgCacheInSeconds,
      fetcher: async () => {
        const staleBefore = new Date();
        staleBefore.setDate(staleBefore.getDate() - STALE_SECRET_THRESHOLD_DAYS);

        return insightsDAL.findProjectWarningsForOrg(orgId, {
          offset: chunkIndex * PROJECT_WARNINGS_CHUNK_SIZE,
          limit: PROJECT_WARNINGS_CHUNK_SIZE,
          staleBefore
        });
      }
    });
  };

  const getSecretsProjects = async (dto: TGetSecretsProjectWarningsDTO): Promise<TSecretsProjectWarnings> => {
    await assertOrgInsightsRead(dto);

    const chunkIndex = Math.floor(dto.offset / PROJECT_WARNINGS_CHUNK_SIZE);
    const chunk = await $getProjectWarningsChunk(dto.orgId, chunkIndex);

    const windowStart = dto.offset - chunkIndex * PROJECT_WARNINGS_CHUNK_SIZE;
    let projects = chunk.projects.slice(windowStart, windowStart + dto.limit);

    if (projects.length < dto.limit && chunk.projects.length === PROJECT_WARNINGS_CHUNK_SIZE) {
      const nextChunk = await $getProjectWarningsChunk(dto.orgId, chunkIndex + 1);
      projects = projects.concat(nextChunk.projects.slice(0, dto.limit - projects.length));
    }

    const totals = chunk.projects.length > 0 || chunkIndex === 0 ? chunk : await $getProjectWarningsChunk(dto.orgId, 0);

    return {
      projects,
      totalProjects: totals.totalProjects,
      projectsWithIssues: totals.projectsWithIssues,
      offset: dto.offset,
      limit: dto.limit
    };
  };

  const getOrgAccessVolume = async (dto: TOrgInsightsDTO): Promise<TOrgAccessVolume> => {
    await assertOrgInsightsRead(dto);

    const appCfg = getConfig();
    if (!appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED || !clickhouseAuditLogDAL) {
      throw new BadRequestError({
        message:
          "Secret access volume requires audit logs to be stored in ClickHouse, which is not enabled on this instance"
      });
    }

    const cacheKey = KeyStorePrefixes.InsightsCache(dto.orgId, "org-access-volume");
    return withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsOrgCacheInSeconds,
      fetcher: async () => {
        const { dates, startDate, endDate } = buildAccessVolumeWindow();

        const rows = await clickhouseAuditLogDAL.countByDateForOrg({
          orgId: dto.orgId,
          eventTypes: VALUE_EVENT_TYPES,
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString()
        });

        const countsByDate = new Map(rows.map((row) => [row.date, row.count]));

        return {
          days: dates.map((date) => ({ date, total: countsByDate.get(date) ?? 0 }))
        };
      }
    });
  };

  const getOrgAuthMethodDistribution = async (dto: TOrgInsightsDTO): Promise<TOrgAuthMethodDistribution> => {
    await assertOrgInsightsRead(dto);

    const appCfg = getConfig();
    if (!appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED || !clickhouseAuditLogDAL) {
      throw new BadRequestError({
        message:
          "Identity authentication method usage requires audit logs to be stored in ClickHouse, which is not enabled on this instance"
      });
    }

    const cacheKey = KeyStorePrefixes.InsightsCache(dto.orgId, "org-auth-method-distribution");
    return withCache({
      keyStore,
      key: cacheKey,
      ttlSeconds: KeyStoreTtls.InsightsOrgCacheInSeconds,
      fetcher: async () => {
        const { startDate, endDate } = buildAccessVolumeWindow();

        const rows = await clickhouseAuditLogDAL.countByIdentityAuthMethodForOrg({
          orgId: dto.orgId,
          eventTypes: VALUE_EVENT_TYPES,
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString()
        });

        const methods = rows
          .map((row) => ({ authMethod: row.authMethod, count: row.count }))
          .sort((a, b) => b.count - a.count);
        const totalFetches = rows.reduce((sum, row) => sum + row.count, 0);

        return { methods, totalFetches };
      }
    });
  };

  // How many static secrets the org created in each of the last 12 UTC calendar weeks.
  //
  // Deleting a secret is a hard delete with no tombstone, so a week can only be counted from the
  // createdAt of secrets that still exist. Past weeks therefore understate what was created then
  // and drift lower as those secrets are deleted.
  const getStaticSecretsUsage = async (dto: TOrgInsightsDTO): Promise<TStaticSecretsUsage> => {
    await assertOrgInsightsRead(dto);

    const { windowStart, currentWeekStart, weekStarts } = buildStaticSecretUsageWindow();
    const currentWeekStartStr = toUtcDateString(currentWeekStart);

    // using two different cache keys because the current week is still in progress, so the count is not yet complete.
    // The prior weeks can have a longer TTL
    const [priorWeeks, createdThisWeek] = await Promise.all([
      withCache({
        keyStore,
        key: KeyStorePrefixes.InsightsCache(dto.orgId, `static-secret-usage:history-weeks:${currentWeekStartStr}`),
        ttlSeconds: KeyStoreTtls.InsightsWeeklyHistoryCacheInSeconds,
        fetcher: () =>
          insightsDAL.findSecretCreationsByWeekForOrg(dto.orgId, {
            createdAtOrAfter: windowStart,
            createdBefore: currentWeekStart
          })
      }),
      withCache({
        keyStore,
        key: KeyStorePrefixes.InsightsCache(dto.orgId, `static-secret-usage:current-week:${currentWeekStartStr}`),
        ttlSeconds: KeyStoreTtls.InsightsOrgCacheInSeconds,
        fetcher: () => insightsDAL.countSecretCreationsForOrg(dto.orgId, { createdAtOrAfter: currentWeekStart })
      })
    ]);

    const creationsByWeek = new Map(priorWeeks.map((row) => [row.weekStart, row.count]));
    creationsByWeek.set(currentWeekStartStr, createdThisWeek);

    // Weeks the org created nothing in are absent from the query, so they are filled with zero
    // here rather than being skipped, keeping the series at one entry per week.
    return {
      weeks: weekStarts.map((weekStart) => ({
        weekStart,
        totalSecrets: creationsByWeek.get(weekStart) ?? 0,
        isPartial: weekStart === currentWeekStartStr
      }))
    };
  };

  const getOrgSecretTypes = async (dto: TOrgInsightsDTO): Promise<TSecretTypes> => {
    await assertOrgInsightsRead(dto);

    return withCache({
      keyStore,
      key: KeyStorePrefixes.InsightsCache(dto.orgId, "secret-types"),
      ttlSeconds: KeyStoreTtls.InsightsCacheInSeconds,
      fetcher: async () => {
        const staleBefore = new Date();
        staleBefore.setDate(staleBefore.getDate() - STALE_SECRET_THRESHOLD_DAYS);

        const counts = await secretClassificationDAL.countByTypeForOrg(dto.orgId, staleBefore);
        return counts.map((row) => ({ ...row, suggestedRotation: SECRET_TYPE_ROTATION_MAP[row.type] ?? null }));
      }
    });
  };

  return {
    getCalendar,
    getAccessVolume,
    getOrgAccessVolume,
    getOrgAuthMethodDistribution,
    getAuthMethodDistribution,
    getSummary,
    getSecretsDuplication,
    getOrgSecretsDuplication,
    searchOrgSecretsByValue,
    getCounts,
    getSecretsUsageInsights,
    getSecretsProjects,
    getStaticSecretsUsage,
    getOrgSecretTypes
  };
};
