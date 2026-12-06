import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import {
  clearPersonalValuesInOrgs,
  TClearPersonalValuesInProjectsDeps
} from "@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-fns";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { terminatePamSessionsLosingGroupAccess } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { groupExitConsumerFactory, withOrgAccessLocks } from "./group-exit-consumer";
import { TGroupMembershipCleanupDALFactory } from "./group-membership-cleanup-dal";

export const GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER = "group-exit-privilege-cleanup";
export const GROUP_EXIT_PROJECT_KEY_CLEANUP_CONSUMER = "group-exit-project-key-cleanup";
export const GROUP_EXIT_AGENT_VAULT_CLEANUP_CONSUMER = "group-exit-agent-vault-cleanup";
export const GROUP_EXIT_ALERT_RECIPIENT_CLEANUP_CONSUMER = "group-exit-alert-recipient-cleanup";
export const GROUP_EXIT_PAM_SESSION_CLEANUP_CONSUMER = "group-exit-pam-session-cleanup";

export type TOrgAccessLockDeps = {
  orgDAL: Pick<TOrgDALFactory, "findById" | "transaction" | "primaryNode">;
  membershipService: Pick<TMembershipService, "within">;
};

// Additional privileges are keyed on actor and project, not on a membership, so they would come back if the member
// were ever added again. Reaps them in every project of the org the member no longer reaches, folder grants included.
export const groupExitPrivilegeCleanupConsumerFactory = (deps: TOrgAccessLockDeps) =>
  groupExitConsumerFactory({
    name: GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER,
    cleanupOrg: async (orgId, { userIds, identityIds }) => {
      await withOrgAccessLocks(deps, { orgId, actorIds: [...userIds, ...identityIds] }, (tx) =>
        deps.membershipService
          .within(sealKnexTransaction(tx))
          .reapUnreachablePrivilegesInOrgs({ orgIds: [orgId], userIds, identityIds })
      );
    }
  });

// Legacy E2EE: a member keeps a project key only while they reach the project.
export const groupExitProjectKeyCleanupConsumerFactory = (
  deps: TOrgAccessLockDeps & {
    groupMembershipCleanupDAL: Pick<TGroupMembershipCleanupDALFactory, "deleteUnreachableProjectKeys">;
  }
) =>
  groupExitConsumerFactory({
    name: GROUP_EXIT_PROJECT_KEY_CLEANUP_CONSUMER,
    cleanupOrg: async (orgId, { userIds }) => {
      if (!userIds.length) return;
      await withOrgAccessLocks(deps, { orgId, actorIds: userIds }, (tx) =>
        deps.groupMembershipCleanupDAL.deleteUnreachableProjectKeys({ orgId, userIds }, tx)
      );
    }
  });

// Keeps the values of members who still hold the service through some bundle, which is the predicate the Agent Vault
// revokes use, not project reach.
export const groupExitAgentVaultCleanupConsumerFactory = (
  deps: TOrgAccessLockDeps & TClearPersonalValuesInProjectsDeps
) =>
  groupExitConsumerFactory({
    name: GROUP_EXIT_AGENT_VAULT_CLEANUP_CONSUMER,
    cleanupOrg: async (orgId, { userIds, identityIds }) => {
      await withOrgAccessLocks(deps, { orgId, actorIds: [...userIds, ...identityIds] }, (tx) =>
        clearPersonalValuesInOrgs(deps, { orgIds: [orgId], userIds, identityIds }, tx)
      );
    }
  });

export const groupExitAlertRecipientCleanupConsumerFactory = (
  deps: TOrgAccessLockDeps & {
    alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
  }
) =>
  groupExitConsumerFactory({
    name: GROUP_EXIT_ALERT_RECIPIENT_CLEANUP_CONSUMER,
    cleanupOrg: async (orgId, { userIds }) => {
      if (!userIds.length) return;
      await withOrgAccessLocks(deps, { orgId, actorIds: userIds }, (tx) =>
        deps.alertChannelRecipientDAL.pruneOutOfScopeRecipients({ userIds }, tx)
      );
    }
  });

// Neither the gateway nor web access re-checks a running session, so a member who lost LaunchSessions with the group
// keeps the tunnel until this runs. The gateway signal names no admin: the consumer can't know who made the change.
export const groupExitPamSessionCleanupConsumerFactory = (
  deps: TOrgAccessLockDeps & {
    pamPermissionService: Pick<TPamPermissionService, "within">;
    pamAccountDAL: Pick<TPamAccountDALFactory, "find">;
    pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
    userDAL: Pick<TUserDALFactory, "findById">;
    gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
    eventBusService: Pick<TEventBusService, "publish">;
  }
) =>
  groupExitConsumerFactory({
    name: GROUP_EXIT_PAM_SESSION_CLEANUP_CONSUMER,
    cleanupOrg: async (orgId, { userIds, identityIds }) => {
      const sendPamCancellations = await withOrgAccessLocks(
        deps,
        { orgId, actorIds: [...userIds, ...identityIds] },
        (tx) =>
          terminatePamSessionsLosingGroupAccess({
            userIds,
            identityIds,
            pamPermissionService: deps.pamPermissionService,
            pamAccountDAL: deps.pamAccountDAL,
            pamSessionDAL: deps.pamSessionDAL,
            userDAL: deps.userDAL,
            gatewayConnectionService: deps.gatewayConnectionService,
            eventBusService: deps.eventBusService,
            tx
          })
      );
      sendPamCancellations?.();
    }
  });
