import { AccessScope, TGroups } from "@app/db/schemas";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";

import { ActorRef } from "../../../ce/models/actor-ref";
import { Membership } from "../../../ce/models/membership";
import { TGroupManagementService, TGroupRoleInput, TOrgGroup } from "../../../ce/services/dependencies";
import { TGroupStore, TGroupStores } from "../dependencies";

const asRoles = ({ slug }: TGroupRoleInput) => [{ role: slug, isTemporary: false as const }];

const customRoleIdsOf = ({ slug, customRoleId }: TGroupRoleInput) =>
  new Map(customRoleId ? [[slug, customRoleId]] : []);

export class GroupManagementService implements TGroupManagementService {
  constructor(
    private readonly groupStore: TGroupStore,
    private readonly transactionRunner: TTransactionRunner<TGroupStores>
  ) {}

  createGroup({
    orgId,
    name,
    slug,
    role
  }: {
    orgId: string;
    name: string;
    slug: string;
    role: TGroupRoleInput;
  }): Promise<TGroups> {
    return this.transactionRunner.run(async ({ stores }) => {
      const group = await stores.groupStore.insert({ orgId, name, slug });
      await stores.membershipStore.insert(
        Membership.create({
          scope: { scope: AccessScope.Organization, orgId },
          actor: ActorRef.group(group.id),
          roles: asRoles(role),
          customRoleIds: customRoleIdsOf(role)
        })
      );
      return group;
    });
  }

  updateGroup({
    orgId,
    groupId,
    rename,
    role
  }: {
    orgId: string;
    groupId: string;
    rename?: { name?: string; slug?: string };
    role?: TGroupRoleInput;
  }): Promise<TGroups> {
    return this.transactionRunner.run(async ({ stores }) => {
      const renamed = rename ? await stores.groupStore.rename(groupId, rename) : null;
      if (role) {
        const [membership] = await stores.membershipStore.findByActors({ scope: AccessScope.Organization, orgId }, [
          ActorRef.group(groupId)
        ]);
        if (!membership) throw new EntityNotFoundError({ message: "Group membership not found" });
        membership.changeRoles(asRoles(role), customRoleIdsOf(role));
        await stores.membershipStore.save(membership);
      }
      if (renamed) return renamed;
      const current = await stores.groupStore.findOrgGroup({ orgId, groupId });
      if (!current) throw new EntityNotFoundError({ message: `Failed to find group with ID ${groupId}` });
      return current.group;
    });
  }

  findOrgGroup(input: { orgId: string; groupId: string }): Promise<TOrgGroup | null> {
    return this.groupStore.findOrgGroup(input);
  }

  listOrgGroups(orgId: string) {
    return this.groupStore.listOrgGroups(orgId);
  }
}
