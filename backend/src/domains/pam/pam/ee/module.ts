import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import type {
  TAuditStreamActivityPolicy,
  TProjectAuditLogScope
} from "@app/domains/platform/audit-log-storage/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { TPamPermissionService } from "../ce/services/pam-permission/service";
import { PamAccountStore } from "./data-access/pam-account-store";
import { PamInstanceCountStore } from "./data-access/pam-instance-count-store";
import { PamOrgUsageStore } from "./data-access/pam-org-usage-store";
import {
  PamInstanceCountService,
  TPamInstanceCounts,
  TPamInstanceCountService
} from "./services/instance-count/service";
import { PamOrgUsageService, TPamOrgUsage, TPamOrgUsageService } from "./services/org-usage/service";
import { PamAuditLogScopeService } from "./services/pam-audit-log-scope/service";
import { PamStreamActivityPolicyService } from "./services/pam-stream-activity-policy/service";

export * from "./models/pam-session-activity-event";
export type { TPamInstanceCounts, TPamInstanceCountService, TPamOrgUsage, TPamOrgUsageService };

export type TPamEeDeps = {
  db: TDbClient;
  projectsService: TProjectsService;
  projectPermissionService: TProjectPermissionService;
  pamPermissionService: TPamPermissionService;
};

export class PamEeModule {
  readonly pamAuditLogScopeService: TProjectAuditLogScope;

  readonly pamStreamActivityPolicyService: TAuditStreamActivityPolicy;

  readonly pamInstanceCountService: TPamInstanceCountService;

  readonly pamOrgUsageService: TPamOrgUsageService;

  constructor({ db, projectsService, projectPermissionService, pamPermissionService }: TPamEeDeps) {
    this.pamAuditLogScopeService = new PamAuditLogScopeService(
      projectPermissionService,
      pamPermissionService,
      new PamAccountStore(poolStoreConnection(db))
    );
    this.pamStreamActivityPolicyService = new PamStreamActivityPolicyService(projectsService, projectPermissionService);
    this.pamInstanceCountService = new PamInstanceCountService(new PamInstanceCountStore(poolStoreConnection(db)));
    this.pamOrgUsageService = new PamOrgUsageService(new PamOrgUsageStore(poolStoreConnection(db)), projectsService);
  }
}
