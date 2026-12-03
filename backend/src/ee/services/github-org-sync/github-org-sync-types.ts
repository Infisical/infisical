import { TActorContext } from "@app/domains/lib/actor-context";
import { AuditLogInfo } from "@app/ee/services/audit-log/audit-log-types";

export interface TSyncAllTeamsDTO {
  orgPermission: TActorContext;
  auditLogInfo: AuditLogInfo;
}

export interface TSyncUserGroupsDTO {
  orgId: string;
  userId: string;
  username: string;
  accessToken: string;
  auditLogInfo: AuditLogInfo;
}

export interface TSyncResult {
  totalUsers: number;
  errors: string[];
  createdTeams: string[];
  updatedTeams: string[];
  removedMemberships: number;
  syncDuration: number;
}
