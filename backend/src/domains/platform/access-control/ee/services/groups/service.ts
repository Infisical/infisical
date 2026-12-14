import { AccessScope } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";

import { Group } from "../../../ce/models/group";
import {
  TCreateGroupInput,
  TGroupManagementService,
  TGroupManagementTransaction,
  TGroupRoleInput,
  TOrgGroup,
  TOwnGroupsQuery
} from "../../../ce/services/dependencies";
import { TGroupStore, TGroupStores } from "../dependencies";
import {
  asRoles,
  createGroup,
  customRoleIdsOf,
  GroupManagementTransaction,
  renameGroup
} from "./group-management-transaction";

export class GroupManagementService implements TGroupManagementService {
  constructor(
    private readonly groupStore: TGroupStore,
    private readonly transactionRunner: TTransactionRunner<TGroupStores>
  ) {}

  createGroup(input: TCreateGroupInput): Promise<Group> {
    return this.transactionRunner.run(({ stores }) => createGroup(stores, input));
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
  }): Promise<Group> {
    return this.transactionRunner.run(async ({ stores }) => {
      const renamed = rename ? await renameGroup(stores, groupId, rename) : null;
      if (role) {
        const [membership] = await stores.membershipStore.findByActors({ scope: AccessScope.Organization, orgId }, [
          Actor.group(groupId)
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

  listOrgGroups(orgId: string, options?: TReadOptions) {
    return this.groupStore.listOrgGroups(orgId, options);
  }

  async listOwnGroups(
    query: TOwnGroupsQuery & { offset: number; limit: number }
  ): Promise<{ groups: Group[]; totalCount: number }> {
    const { offset, limit, ...filter } = query;
    const [groups, totalCount] = await Promise.all([
      this.groupStore.listOwnedByOrg({ ...filter, offset, limit }),
      this.groupStore.countOwnedByOrg(filter)
    ]);
    return { groups, totalCount };
  }

  findOwnGroup(input: { orgId: string; groupId: string }): Promise<Group | null> {
    return this.groupStore.findOwnedByOrg(input);
  }

  within(tx: TTransaction): TGroupManagementTransaction {
    return new GroupManagementTransaction(this.transactionRunner.within(tx));
  }
}
