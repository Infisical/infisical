import { Knex } from "knex";

import { AccessScope, RESOURCE_SCOPE, TMemberships } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { terminatePamSessionsForUsers } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { groupBy } from "@app/lib/fn";

import { TAlertChannelRecipientDALFactory } from "../alert/alert-channel-recipient-dal";
import { TProjectKeyDALFactory } from "../project-key/project-key-dal";
import { TApplicationMembershipCleanupServiceFactory } from "./application-membership-cleanup-service";

type TProjectAccessRevokeServiceFactoryDep = {
  membershipService: Pick<TMembershipService, "within">;
  projectKeyDAL: Pick<TProjectKeyDALFactory, "deleteForReceiversInOrgs">;
  applicationMembershipCleanupService: Pick<
    TApplicationMembershipCleanupServiceFactory,
    "cleanupActorsApplicationMembershipsInOrgs"
  >;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "findLiveByOrgAndUserIds" | "update">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  eventBusService: Pick<TEventBusService, "publish">;
};

export type TProjectAccessRevokeServiceFactory = ReturnType<typeof projectAccessRevokeServiceFactory>;

type TRevokedProjectResource = { projectId: string; resourceType: string; resourceId: string };
export type TRevokedProjectAccess = {
  orgId: string;
  userId?: string;
  identityId?: string;
  projectIds: string[];
  resources: TRevokedProjectResource[];
};

type TRevokedRow = Pick<
  TMemberships,
  | "scope"
  | "scopeOrgId"
  | "scopeProjectId"
  | "scopeResourceType"
  | "scopeResourceId"
  | "actorUserId"
  | "actorIdentityId"
>;

const toRevoked = (rows: TRevokedRow[]) => ({
  projectIds: rows.filter((row) => row.scope === AccessScope.Project).map((row) => row.scopeProjectId as string),
  resources: rows
    .filter((row) => row.scope === RESOURCE_SCOPE)
    .map((row) => ({
      projectId: row.scopeProjectId as string,
      resourceType: row.scopeResourceType as string,
      resourceId: row.scopeResourceId as string
    }))
});

// The one list of what leaving an org's projects takes away: project and resource rows, keys, privileges,
// approver and alert recipient slots, live PAM sessions. Actor + project stuff is reaped across every
// project in the orgs, since it can exist in group-only projects. Everything runs in the caller's tx.
export const projectAccessRevokeServiceFactory = ({
  membershipService,
  projectKeyDAL,
  applicationMembershipCleanupService,
  alertChannelRecipientDAL,
  pamSessionDAL,
  gatewayConnectionService,
  eventBusService
}: TProjectAccessRevokeServiceFactoryDep) => {
  // Runs in the caller's tx; call the returned PAM cancellation sender after commit.
  const revokeActorsInOrgs = async (
    { orgIds, userIds = [], identityIds = [] }: { orgIds: string[]; userIds?: string[]; identityIds?: string[] },
    tx: Knex
  ): Promise<{ revoked: TRevokedProjectAccess[]; sendPamCancellations: () => void }> => {
    if (!orgIds.length || (!userIds.length && !identityIds.length)) {
      return { revoked: [], sendPamCancellations: () => {} };
    }

    // Every project of the orgs, pending deletion included (so restoring one can't bring back an offboarded actor's
    // access), selected by org in each query: a large org's project ids would pass Postgres's bind limit.
    const { removed } = await membershipService
      .within(sealKnexTransaction(tx))
      .revokeProjectAccessInOrgs({ orgIds, userIds, identityIds });
    const projectRows: TRevokedRow[] = removed.map((membership) => membership.toJSON());
    const resourceRows = await applicationMembershipCleanupService.cleanupActorsApplicationMembershipsInOrgs(
      { orgIds, userIds, identityIds },
      tx
    );

    if (userIds.length) {
      await projectKeyDAL.deleteForReceiversInOrgs({ receiverIds: userIds, orgIds }, tx);
    }

    if (userIds.length) {
      await alertChannelRecipientDAL.pruneOutOfScopeRecipients({ userIds }, tx);
    }

    const sendPamCancellations = await terminatePamSessionsForUsers({
      orgIds,
      userIds,
      pamSessionDAL,
      gatewayConnectionService,
      eventBusService,
      tx
    });

    const rows = [...projectRows, ...resourceRows].filter((row) => row.actorUserId || row.actorIdentityId);
    const revoked: TRevokedProjectAccess[] = Object.values(
      groupBy(rows, (row) => `${row.scopeOrgId}|${row.actorUserId ?? ""}|${row.actorIdentityId ?? ""}`)
    ).map((actorRows) => {
      const [{ scopeOrgId, actorUserId, actorIdentityId }] = actorRows;
      return {
        orgId: scopeOrgId as string,
        userId: actorUserId ?? undefined,
        identityId: actorIdentityId ?? undefined,
        ...toRevoked(actorRows)
      };
    });

    return { revoked, sendPamCancellations };
  };

  return { revokeActorsInOrgs };
};
