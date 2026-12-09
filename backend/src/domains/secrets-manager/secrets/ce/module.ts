import { TDbClient } from "@app/db";
import { ProjectType } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TActorGrantsService, TGroupService } from "@app/domains/platform/access-control/ce/module";
import { Meter, TProductUsageCounters } from "@app/domains/platform/license/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { EnvironmentStore } from "./data-access/environment-store";
import { FolderGrantCache } from "./data-access/folder-grant-cache";
import { FolderLocationStore } from "./data-access/folder-location-store";
import { MemberNameStore } from "./data-access/member-name-store";
import { ServiceTokenStore } from "./data-access/service-token-store";
import { SecretsEnvironmentService, TSecretsEnvironmentService } from "./services/environments/service";
import { SecretsPermissionService, TSecretsPermissionService } from "./services/secrets-permission/service";

export * from "./models/folder-grant";
export * from "./models/folder-grants";
export * from "./models/permissions/folder-roles";
export * from "./models/secret-read-access";
export * from "./models/service-token";
export type {
  TDirectMemberPermission,
  TGroupMemberPermission,
  TMemberRoleSummary,
  TProjectMemberPermissions
} from "./services/secrets-permission/project-member-permissions";
export type { TSecretsPermissionTransaction } from "./services/secrets-permission/secrets-permission-transaction";
export type { TDeletedEnvironment, TEnvironmentDeletedBy } from "./services/dependencies";
export type { TEnvironmentSummary, TSecretsEnvironmentService } from "./services/environments/service";
export type {
  TFolderGrantTargetInput,
  TSecretsPermission,
  TSecretsPermissionService
} from "./services/secrets-permission/service";

export type TSecretsDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  projectPermissionService: TProjectPermissionService;
  actorGrantsService: TActorGrantsService;
  groupService: TGroupService;
  projectsService: TProjectsService;
  // Seconds cached folder grants skip the fingerprint check. 0 checks every read (used by tests).
  cacheMarkerTtlSeconds?: number;
};

// Secret Manager permissions (project roles plus folder grants, service tokens) and its usage counter.
export class SecretsModule {
  readonly usageCounters: Pick<TProductUsageCounters, "secret_identities">;

  readonly secretsPermissionService: TSecretsPermissionService;

  readonly secretsEnvironmentService: TSecretsEnvironmentService;

  constructor({
    db,
    keyStore,
    projectPermissionService,
    actorGrantsService,
    groupService,
    projectsService,
    cacheMarkerTtlSeconds
  }: TSecretsDeps) {
    const connection = poolStoreConnection(db);
    this.secretsPermissionService = new SecretsPermissionService(
      projectPermissionService,
      actorGrantsService,
      groupService,
      projectsService,
      new ServiceTokenStore(connection),
      new FolderLocationStore(connection),
      new MemberNameStore(connection),
      new FolderGrantCache(keyStore, cacheMarkerTtlSeconds)
    );
    this.secretsEnvironmentService = new SecretsEnvironmentService(new EnvironmentStore(connection));
    this.usageCounters = {
      secret_identities: {
        meter: Meter.SecretIdentities,
        count: (orgId) => projectsService.countProjectIdentities(ProjectType.SecretManager, orgId),
        breakdown: async (orgId) => {
          const [{ users, identities }, rows] = await Promise.all([
            projectsService.countProjectIdentitiesByKind(ProjectType.SecretManager, orgId ?? undefined),
            projectsService.getProjectIdentityBreakdown(ProjectType.SecretManager, orgId ?? undefined)
          ]);
          return { total: users + identities, users, rows };
        }
      }
    };
  }
}
