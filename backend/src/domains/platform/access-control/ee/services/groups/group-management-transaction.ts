import { AccessScope, TGroups } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { TTransactionRunner } from "@app/domains/lib/transactions";

import { Membership } from "../../../ce/models/membership";
import { TGroupManagementTransaction, TGroupRoleInput } from "../../../ce/services/dependencies";
import { TGroupStores } from "../dependencies";

export const asRoles = ({ slug }: TGroupRoleInput) => [{ role: slug, isTemporary: false as const }];

export const customRoleIdsOf = ({ slug, customRoleId }: TGroupRoleInput) =>
  new Map(customRoleId ? [[slug, customRoleId]] : []);

export const createGroup = async (
  stores: TGroupStores,
  { orgId, name, slug, role }: { orgId: string; name: string; slug: string; role: TGroupRoleInput }
): Promise<TGroups> => {
  const group = await stores.groupStore.insert({ orgId, name, slug });
  await stores.membershipStore.insert(
    Membership.create({
      scope: { scope: AccessScope.Organization, orgId },
      actor: Actor.group(group.id),
      roles: asRoles(role),
      customRoleIds: customRoleIdsOf(role)
    })
  );
  return group;
};

export class GroupManagementTransaction implements TGroupManagementTransaction {
  constructor(private readonly transactionRunner: TTransactionRunner<TGroupStores>) {}

  createGroup(input: { orgId: string; name: string; slug: string; role: TGroupRoleInput }): Promise<TGroups> {
    return this.transactionRunner.run(({ stores }) => createGroup(stores, input));
  }

  renameGroup({ groupId, name }: { groupId: string; name: string }): Promise<TGroups> {
    return this.transactionRunner.run(({ stores }) => stores.groupStore.rename(groupId, { name }));
  }

  findOwnGroup(input: { orgId: string; groupId: string }): Promise<TGroups | null> {
    return this.transactionRunner.run(({ stores }) => stores.groupStore.findOwnedByOrg(input));
  }

  findOwnGroupByName(input: { orgId: string; name: string }): Promise<TGroups | null> {
    return this.transactionRunner.run(({ stores }) => stores.groupStore.findOwnedByOrgByName(input));
  }
}
