import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import type {
  TAuditStreamActivityPolicy,
  TProjectAuditLogView
} from "@app/domains/platform/audit-log-streams/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { TPamPermissionService } from "../ce/services/pam-permission/service";
import { PamAccountStore } from "./data-access/pam-account-store";
import { PamAuditLogViewService } from "./services/pam-audit-log-view/service";
import { PamStreamActivityPolicyService } from "./services/pam-stream-activity-policy/service";

export * from "./models/pam-session-activity-event";

export type TPamEeDeps = {
  db: TDbClient;
  projectsService: TProjectsService;
  projectPermissionService: TProjectPermissionService;
  pamPermissionService: TPamPermissionService;
};

// What PAM hands Audit Log Streams: how its projects' audit logs are scoped, and who may stream session activity.
export class PamEeModule {
  readonly pamAuditLogViewService: TProjectAuditLogView;

  readonly pamStreamActivityPolicyService: TAuditStreamActivityPolicy;

  constructor({ db, projectsService, projectPermissionService, pamPermissionService }: TPamEeDeps) {
    this.pamAuditLogViewService = new PamAuditLogViewService(
      projectPermissionService,
      pamPermissionService,
      new PamAccountStore(poolStoreConnection(db))
    );
    this.pamStreamActivityPolicyService = new PamStreamActivityPolicyService(projectsService, projectPermissionService);
  }
}
