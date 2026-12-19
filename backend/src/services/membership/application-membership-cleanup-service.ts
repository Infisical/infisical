import { Knex } from "knex";

import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TApprovalLifecycleService } from "@app/domains/platform/approvals/ce/module";
import {
  clearPersonalValuesInOrgs,
  clearPersonalValuesInProjects,
  TClearPersonalValuesInProjectsDeps
} from "@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-fns";

import { ApprovalPolicyScope } from "../approval-policy/approval-policy-enums";
import { ApplicationMemberKind } from "../pki-application/pki-application-types";

type TApplicationMembershipCleanupServiceFactoryDep = TClearPersonalValuesInProjectsDeps & {
  membershipService: Pick<TMembershipService, "within">;
  approvalLifecycleService: Pick<TApprovalLifecycleService, "within">;
};

export type TApplicationMembershipCleanupServiceFactory = ReturnType<typeof applicationMembershipCleanupServiceFactory>;

const APPLICATION_APPROVAL_SCOPES = [ApprovalPolicyScope.PkiApplication, ApprovalPolicyScope.Signer];
const ORG_EXIT_APPROVAL_SCOPES = [...APPLICATION_APPROVAL_SCOPES, ApprovalPolicyScope.PamFolder];

export const applicationMembershipCleanupServiceFactory = ({
  membershipService,
  approvalLifecycleService,
  agentVaultPersonalValueDAL,
  userGroupMembershipDAL,
  identityGroupMembershipDAL
}: TApplicationMembershipCleanupServiceFactoryDep) => {
  // Runs after the actor's project membership and grants are deleted, since the clear keeps the values of anyone who
  // still holds a grant or a project admin role. Values only exist in Agent Vault projects, so other project ids
  // find nothing.
  const clearAgentVaultPersonalValues = (
    args: { projectIds: string[]; userIds?: string[]; identityIds?: string[]; groupIds?: string[] },
    tx: Knex
  ) =>
    clearPersonalValuesInProjects(
      { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
      args,
      tx
    );

  const cleanupActorApplicationMemberships = async (
    {
      projectId,
      actorKind,
      actorId
    }: {
      projectId: string;
      actorKind: ApplicationMemberKind;
      actorId: string;
    },
    tx: Knex
  ) => {
    if (actorKind !== ApplicationMemberKind.Identity) {
      const userId = actorKind === ApplicationMemberKind.User ? actorId : undefined;
      const groupId = actorKind === ApplicationMemberKind.Group ? actorId : undefined;
      for (const scopeType of APPLICATION_APPROVAL_SCOPES) {
        // eslint-disable-next-line no-await-in-loop
        await approvalLifecycleService
          .within(sealKnexTransaction(tx))
          .removeApprover({ projectId, scopeType, userId, groupId });
      }
    }

    await membershipService.within(sealKnexTransaction(tx)).removeResourceMembershipsInProjects({
      projectIds: [projectId],
      userIds: actorKind === ApplicationMemberKind.User ? [actorId] : [],
      identityIds: actorKind === ApplicationMemberKind.Identity ? [actorId] : [],
      groupIds: actorKind === ApplicationMemberKind.Group ? [actorId] : []
    });

    await clearAgentVaultPersonalValues(
      {
        projectIds: [projectId],
        userIds: actorKind === ApplicationMemberKind.User ? [actorId] : [],
        identityIds: actorKind === ApplicationMemberKind.Identity ? [actorId] : [],
        groupIds: actorKind === ApplicationMemberKind.Group ? [actorId] : []
      },
      tx
    );
  };

  const cleanupUsersApplicationMemberships = async (
    { projectId, userIds }: { projectId: string; userIds: string[] },
    tx: Knex
  ) => {
    if (!userIds.length) return;

    await approvalLifecycleService
      .within(sealKnexTransaction(tx))
      .removeUserApprovers({ projectIds: [projectId], userIds, scopeTypes: APPLICATION_APPROVAL_SCOPES });

    await membershipService
      .within(sealKnexTransaction(tx))
      .removeResourceMembershipsInProjects({ projectIds: [projectId], userIds });

    await clearAgentVaultPersonalValues({ projectIds: [projectId], userIds }, tx);
  };

  // Finds the orgs' projects in each query (pending deletion included): a large org's ids would pass the bind limit.
  const cleanupActorsApplicationMembershipsInOrgs = async (
    { orgIds, userIds, identityIds }: { orgIds: string[]; userIds: string[]; identityIds: string[] },
    tx: Knex
  ) => {
    if (!orgIds.length) return [];

    if (userIds.length) {
      await approvalLifecycleService
        .within(sealKnexTransaction(tx))
        .removeUsersFromPoliciesInOrgs({ orgIds, userIds, scopeTypes: ORG_EXIT_APPROVAL_SCOPES });
    }

    const { removed } = await membershipService
      .within(sealKnexTransaction(tx))
      .removeResourceMembershipsInOrgs({ orgIds, userIds, identityIds });

    await clearPersonalValuesInOrgs(
      { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
      { orgIds, userIds, identityIds },
      tx
    );

    return removed.map((membership) => membership.toJSON());
  };

  return {
    cleanupActorApplicationMemberships,
    cleanupUsersApplicationMemberships,
    cleanupActorsApplicationMembershipsInOrgs
  };
};
