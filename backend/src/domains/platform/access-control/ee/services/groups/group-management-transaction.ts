import { AccessScope } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";

import { Group } from "../../../ce/models/group";
import { Membership } from "../../../ce/models/membership";
import { TCreateGroupInput, TGroupManagementTransaction, TGroupRoleInput } from "../../../ce/services/dependencies";
import { TGroupStores } from "../dependencies";

export const asRoles = ({ slug }: TGroupRoleInput) => [{ role: slug, isTemporary: false as const }];

export const customRoleIdsOf = ({ slug, customRoleId }: TGroupRoleInput) =>
  new Map(customRoleId ? [[slug, customRoleId]] : []);

export const createGroup = async (
  stores: TGroupStores,
  { orgId, name, slug, role, countCap }: TCreateGroupInput
): Promise<Group> => {
  if (countCap) countCap.assertWithin(await stores.groupStore.countInOrgTree(countCap.rootOrgId));
  const group = await stores.groupStore.insert(Group.create({ orgId, name, slug }));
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

export const renameGroup = async (
  stores: TGroupStores,
  groupId: string,
  change: { name?: string; slug?: string }
): Promise<Group> => {
  const group = await stores.groupStore.findByIdForUpdate(groupId);
  if (!group) throw new EntityNotFoundError({ message: `Failed to find group with ID ${groupId}` });
  group.rename(change);
  return stores.groupStore.save(group);
};

export class GroupManagementTransaction implements TGroupManagementTransaction {
  constructor(private readonly transactionRunner: TTransactionRunner<TGroupStores>) {}

  createGroup(input: TCreateGroupInput): Promise<Group> {
    return this.transactionRunner.run(({ stores }) => createGroup(stores, input));
  }

  renameGroup({ groupId, name }: { groupId: string; name: string }): Promise<Group> {
    return this.transactionRunner.run(({ stores }) => renameGroup(stores, groupId, { name }));
  }

  findOwnGroup(input: { orgId: string; groupId: string }): Promise<Group | null> {
    return this.transactionRunner.run(({ stores }) => stores.groupStore.findOwnedByOrg(input));
  }

  findOwnGroupByName(input: { orgId: string; name: string }): Promise<Group | null> {
    return this.transactionRunner.run(({ stores }) => stores.groupStore.findOwnedByOrgByName(input));
  }
}
