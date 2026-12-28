import { OrganizationActionScope, OrgMembershipRole } from "@app/db/schemas";
import { TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { OrgMembershipState, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";

import { AccountDeletion, TAccountDeletionRecord, TDeletionOrg } from "../../models/account-deletion";
import { ServerAdmins } from "../../models/server-admins";
import { TUserStore, TUserStores } from "../dependencies";
import { hasAtLeastNonGhostUsers } from "../helpers/non-ghost-users";
import { TUserTransaction, UserTransaction } from "./user-transaction";

const SIGN_IN_USER_PAGE_SIZE = 100;

// Who may delete an account, and the deletes themselves on the orchestrator's transaction.
export type TAccountDeletionService = {
  // What deleting the user's own account would take with it, and what stops it.
  getEligibility(userId: string): Promise<TAccountDeletionRecord>;
  // Refuses the deletion of the actor's own account (see AccountDeletion.assertDeletable), then any org it would take
  // with it that the current login can't act in (not a member, or its SSO policy). Returns those orgs, which the
  // caller deletes before the account.
  authorizeSelfDeletion(input: { actor: TActorContext; lastMemberOrganizationIds?: string[] }): Promise<TDeletionOrg[]>;
  // The server admin console's deletes: one user, or several at once. Refuses to leave the instance without a server
  // admin.
  authorizeAdminDeletion(input: { userId: string } | { userIds: string[] }): Promise<void>;
  // For the deletion orchestrators, which keep the transaction for the cleanup other modules still own.
  within(tx: TTransaction): TUserTransaction;
};

export class AccountDeletionService implements TAccountDeletionService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly transactionRunner: TTransactionRunner<TUserStores>,
    private readonly membershipService: TMembershipService,
    private readonly organizationsService: TOrganizationsService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly ssoSessionService: TSsoSessionService,
    private readonly eventEmitterService: TEventEmitterService
  ) {}

  async getEligibility(userId: string): Promise<TAccountDeletionRecord> {
    return (await this.assessDeletion(userId)).toJSON();
  }

  async authorizeSelfDeletion({
    actor,
    lastMemberOrganizationIds
  }: {
    actor: TActorContext;
    lastMemberOrganizationIds?: string[];
  }): Promise<TDeletionOrg[]> {
    const deletion = await this.assessDeletion(actor.principal.id);
    const lastMemberOrgs = deletion.assertDeletable(lastMemberOrganizationIds);

    for (const org of lastMemberOrgs) {
      // eslint-disable-next-line no-await-in-loop
      const refusal = await this.findLoginRefusal(actor, org.id);
      if (refusal) throw AccountDeletion.loginCannotDeleteOrg(org, refusal);
    }
    return lastMemberOrgs;
  }

  async authorizeAdminDeletion(input: { userId: string } | { userIds: string[] }): Promise<void> {
    const serverAdmins = ServerAdmins.of(await this.userStore.listServerAdminIds({ readFrom: ReadFrom.Primary }));
    if ("userId" in input) serverAdmins.assertCanDeleteUser(input.userId);
    else serverAdmins.assertCanDeleteUsers(input.userIds);
  }

  within(tx: TTransaction): TUserTransaction {
    return new UserTransaction(this.transactionRunner.within(tx), this.eventEmitterService.within(tx));
  }

  // Why the actor's login could not act in the org: not a member, or the org's SSO policy. Null when it can.
  private async findLoginRefusal(actor: TActorContext, orgId: string): Promise<string | null> {
    try {
      const orgActor = await this.actorContextService.forPrincipal({ principal: actor.principal, orgId });
      await this.orgPermissionService.getOrgPermission({
        actor: orgActor,
        scope: OrganizationActionScope.Any
      });
      const ssoRefusal = await this.ssoSessionService.findSsoSessionRefusal(orgActor);
      return ssoRefusal?.message ?? null;
    } catch (error) {
      if (error instanceof PermissionDeniedError) return error.message;
      throw error;
    }
  }

  // Everything here reads the primary: the org lists pick orgs to delete, and replica lag could hide someone who just
  // joined or a server admin who was just granted or revoked.
  private async assessDeletion(userId: string): Promise<AccountDeletion> {
    const serverAdmins = ServerAdmins.of(await this.userStore.listServerAdminIds({ readFrom: ReadFrom.Primary }));
    const lastMemberOrgs = await this.listOrgsWhereLastMember(userId);
    const lastAdminOrgIds = await this.membershipService.listOrgsWhereUserIsLastRoleHolder(
      { userId, role: OrgMembershipRole.Admin },
      { readFrom: ReadFrom.Primary }
    );
    const lastAdminOrgs = await this.organizationsService.listOrgNames(lastAdminOrgIds, { readFrom: ReadFrom.Primary });
    return AccountDeletion.assess({ isOnlyServerAdmin: serverAdmins.isOnly(userId), lastMemberOrgs, lastAdminOrgs });
  }

  // Root orgs the user can sign in to (an active membership that is not invited) where no other non-ghost user can,
  // directly or through a group, in the org or any org under it.
  private async listOrgsWhereLastMember(userId: string): Promise<{ id: string; name: string }[]> {
    const signInOrgIds = (await this.membershipService.listUserOrgMemberships(userId, { readFrom: ReadFrom.Primary }))
      .filter((membership) => OrgMembershipState.of(membership).allowsSignIn)
      .map((membership) => membership.orgId);
    if (!signInOrgIds.length) return [];
    const trees = await this.organizationsService.listRootOrgTrees(signInOrgIds, { readFrom: ReadFrom.Primary });
    const lastMemberOrgs: { id: string; name: string }[] = [];
    for (const tree of trees) {
      // eslint-disable-next-line no-await-in-loop
      if (!(await this.hasOtherSignInUser(tree.orgIds, userId))) lastMemberOrgs.push({ id: tree.id, name: tree.name });
    }
    return lastMemberOrgs;
  }

  private hasOtherSignInUser(orgIds: string[], userId: string): Promise<boolean> {
    return hasAtLeastNonGhostUsers({
      userStore: this.userStore,
      pageUserIds: (afterUserId) =>
        this.membershipService.pageSignInUserIds(
          { orgIds, excludeUserId: userId, afterUserId, limit: SIGN_IN_USER_PAGE_SIZE },
          { readFrom: ReadFrom.Primary }
        ),
      threshold: 1,
      pageSize: SIGN_IN_USER_PAGE_SIZE,
      options: { readFrom: ReadFrom.Primary }
    });
  }
}
