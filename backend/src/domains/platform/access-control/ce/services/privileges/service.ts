import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";

import { Privilege, TNewGrantPrivilege, TNewPrivilege, TPrivilegeChanges } from "../../models/privilege";
import {
  TAccessControlStores,
  TActorPrivilegeScope,
  TPrivilegeApprovalStatus,
  TPrivilegeHolderFilter,
  TPrivilegeStore
} from "../dependencies";
import { DeletedPrivilegeGrants } from "../helpers/deleted-privilege-grants";

export type TPrivilegesTransaction = {
  // Call membershipService.within(tx).lockUserProjectMemberships first so a concurrent removal can't miss the new row.
  createGrantPrivilege(input: TNewGrantPrivilege): Promise<Privilege>;
  findUserIdsWithActivePrivilege(input: TPrivilegeHolderFilter): Promise<Set<string>>;
};

// Folder grants don't count toward it.
export type TPrivilegeCountCap = { assertWithin: (used: number) => void };

export type TPrivilegeService = {
  createPrivilege(input: TNewPrivilege & { countCap?: TPrivilegeCountCap }): Promise<Privilege>;
  // The cap is checked only when the change brings an expired privilege back, since only then does it take a slot.
  changePrivilege(
    input: TActorPrivilegeScope & { privilegeId: string; changes: TPrivilegeChanges; countCap?: TPrivilegeCountCap }
  ): Promise<Privilege>;
  deletePrivilege(input: TActorPrivilegeScope & { privilegeId: string }): Promise<Privilege>;
  getPrivilege(input: TActorPrivilegeScope & { privilegeId: string }): Promise<Privilege>;
  getPrivilegeByName(input: TActorPrivilegeScope & { name: string }): Promise<Privilege>;
  // Null when not found, for callers that handle that themselves.
  listPrivileges(input: TActorPrivilegeScope): Promise<Privilege[]>;
  listPrivilegesWithApprovalStatus(
    input: TActorPrivilegeScope
  ): Promise<{ privilege: Privilege; approval: TPrivilegeApprovalStatus }[]>;
  // Any holder.
  findPrivilegeById(privilegeId: string): Promise<Privilege | null>;
  findPrivilegeByNameInProject(input: { projectId: string; name: string }): Promise<Privilege | null>;
  isLinkedToAccessApproval(privilegeId: string): Promise<boolean>;
  // Folder grants don't count.
  findUserIdsWithActivePrivilege(input: TPrivilegeHolderFilter, options?: TReadOptions): Promise<Set<string>>;
  within(tx: TTransaction): TPrivilegesTransaction;
};

const notFoundById = (privilegeId: string) =>
  new EntityNotFoundError({ message: `Additional privilege with id ${privilegeId} doesn't exist` });

// No permission checks: the scope owner authorizes, then calls this.
export class PrivilegeService implements TPrivilegeService {
  constructor(
    private readonly privilegeStore: TPrivilegeStore,
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>,
    private readonly deletedPrivilegeGrants: DeletedPrivilegeGrants
  ) {}

  async createPrivilege({ countCap, ...input }: TNewPrivilege & { countCap?: TPrivilegeCountCap }): Promise<Privilege> {
    if (countCap) {
      countCap.assertWithin(
        await this.privilegeStore.countForActor(
          { projectId: input.projectId, actor: input.actor },
          { readFrom: ReadFrom.Primary }
        )
      );
    }
    const taken = await this.privilegeStore.findForActor({
      projectId: input.projectId,
      actor: input.actor,
      name: input.name,
      includeFolderGrants: true
    });
    if (taken) throw new RuleViolationError({ message: `Additional privilege with name ${input.name} exists` });
    return this.privilegeStore.insert(Privilege.create(input));
  }

  async changePrivilege({
    privilegeId,
    changes,
    countCap,
    ...scope
  }: TActorPrivilegeScope & {
    privilegeId: string;
    changes: TPrivilegeChanges;
    countCap?: TPrivilegeCountCap;
  }): Promise<Privilege> {
    // From the primary: save writes back every field, so a lagging replica's copy would undo a change just made.
    const privilege = await this.privilegeStore.findForActor(
      { ...scope, id: privilegeId },
      { readFrom: ReadFrom.Primary }
    );
    if (!privilege) throw notFoundById(privilegeId);
    const changed = privilege.change(changes);
    const now = new Date();
    if (countCap && privilege.hasExpired(now) && !changed.hasExpired(now)) {
      countCap.assertWithin(await this.privilegeStore.countForActor(scope, { readFrom: ReadFrom.Primary }));
    }
    return this.privilegeStore.save(changed);
  }

  async deletePrivilege({ privilegeId, ...scope }: TActorPrivilegeScope & { privilegeId: string }): Promise<Privilege> {
    const privilege = await this.privilegeStore.findForActor({ ...scope, id: privilegeId });
    if (!privilege) throw notFoundById(privilegeId);
    const deleted = await this.transactionRunner.run(async ({ stores, tx }) => {
      const row = await stores.privilegeStore.deleteById(privilege.id);
      await this.deletedPrivilegeGrants.within(tx).report([row?.grantId]);
      return row;
    });
    if (!deleted) throw notFoundById(privilegeId);
    return deleted;
  }

  async getPrivilege({ privilegeId, ...scope }: TActorPrivilegeScope & { privilegeId: string }): Promise<Privilege> {
    const privilege = await this.privilegeStore.findForActor({ ...scope, id: privilegeId });
    if (!privilege) throw notFoundById(privilegeId);
    return privilege;
  }

  async getPrivilegeByName({ name, ...scope }: TActorPrivilegeScope & { name: string }): Promise<Privilege> {
    const privilege = await this.privilegeStore.findForActor({ ...scope, name });
    if (!privilege) throw new EntityNotFoundError({ message: `Additional privilege with name ${name} doesn't exist` });
    return privilege;
  }

  listPrivileges(scope: TActorPrivilegeScope): Promise<Privilege[]> {
    return this.privilegeStore.listForActor(scope);
  }

  listPrivilegesWithApprovalStatus(scope: TActorPrivilegeScope) {
    return this.privilegeStore.listForActorWithApprovalStatus(scope);
  }

  findPrivilegeById(privilegeId: string): Promise<Privilege | null> {
    return this.privilegeStore.findById(privilegeId);
  }

  findPrivilegeByNameInProject(input: { projectId: string; name: string }): Promise<Privilege | null> {
    return this.privilegeStore.findByNameInProject(input);
  }

  isLinkedToAccessApproval(privilegeId: string): Promise<boolean> {
    return this.privilegeStore.isLinkedToAccessApproval(privilegeId);
  }

  findUserIdsWithActivePrivilege(input: TPrivilegeHolderFilter, options?: TReadOptions): Promise<Set<string>> {
    return this.privilegeStore.findUserIdsWithActivePrivilege(input, options);
  }

  within(tx: TTransaction): TPrivilegesTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      createGrantPrivilege: (input) =>
        runner.run(({ stores }) => stores.privilegeStore.insert(Privilege.issueForGrant(input))),
      findUserIdsWithActivePrivilege: (input) =>
        runner.run(({ stores }) => stores.privilegeStore.findUserIdsWithActivePrivilege(input))
    };
  }
}
