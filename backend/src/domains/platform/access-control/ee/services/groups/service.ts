import { AccessScope, TGroups } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";

import {
  TGroupManagementService,
  TGroupManagementTransaction,
  TGroupRoleInput,
  TOrgGroup,
  TOwnGroupsQuery
} from "../../../ce/services/dependencies";
import { TGroupStore, TGroupStores } from "../dependencies";
import { asRoles, createGroup, customRoleIdsOf, GroupManagementTransaction } from "./group-management-transaction";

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
    return this.transactionRunner.run(({ stores }) => createGroup(stores, { orgId, name, slug, role }));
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
  ): Promise<{ groups: TGroups[]; totalCount: number }> {
    const { offset, limit, ...filter } = query;
    const [groups, totalCount] = await Promise.all([
      this.groupStore.listOwnedByOrg({ ...filter, offset, limit }),
      this.groupStore.countOwnedByOrg(filter)
    ]);
    return { groups, totalCount };
  }

  findOwnGroup(input: { orgId: string; groupId: string }): Promise<TGroups | null> {
    return this.groupStore.findOwnedByOrg(input);
  }

  within(tx: TTransaction): TGroupManagementTransaction {
    return new GroupManagementTransaction(this.transactionRunner.within(tx));
  }
}
