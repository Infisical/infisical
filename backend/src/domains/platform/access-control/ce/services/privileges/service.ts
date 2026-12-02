import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";

import { Privilege, TNewPrivilege, TPrivilegeChanges } from "../../models/privilege";
import { TAccessControlStores, TActorPrivilegeScope, TPrivilegeApprovalStatus, TPrivilegeStore } from "../dependencies";

export type TPrivilegeService = {
  createPrivilege(input: TNewPrivilege): Promise<Privilege>;
  changePrivilege(
    input: TActorPrivilegeScope & { privilegeId: string; changes: TPrivilegeChanges }
  ): Promise<Privilege>;
  deletePrivilege(input: TActorPrivilegeScope & { privilegeId: string }): Promise<Privilege>;
  getPrivilege(input: TActorPrivilegeScope & { privilegeId: string }): Promise<Privilege>;
  getPrivilegeByName(input: TActorPrivilegeScope & { name: string }): Promise<Privilege>;
  // Null when the actor has no such privilege, for callers that answer that case themselves.
  findPrivilege(input: TActorPrivilegeScope & { privilegeId: string }): Promise<Privilege | null>;
  listPrivileges(input: TActorPrivilegeScope): Promise<Privilege[]>;
  listPrivilegesWithApprovalStatus(
    input: TActorPrivilegeScope
  ): Promise<{ privilege: Privilege; approval: TPrivilegeApprovalStatus }[]>;
  // Lookups by what a caller names it with, whoever holds it.
  findPrivilegeById(privilegeId: string): Promise<Privilege | null>;
  findPrivilegeByNameInProject(input: { projectId: string; name: string }): Promise<Privilege | null>;
  isLinkedToAccessApproval(privilegeId: string): Promise<boolean>;
};

const notFoundById = (privilegeId: string) =>
  new EntityNotFoundError({ message: `Additional privilege with id ${privilegeId} doesn't exist` });

// A user's or identity's additional privileges in a project. No permission checks: the scope owner decides who may
// change them and calls this after.
export class PrivilegeService implements TPrivilegeService {
  constructor(
    private readonly privilegeStore: TPrivilegeStore,
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>
  ) {}

  async createPrivilege(input: TNewPrivilege): Promise<Privilege> {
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
    ...scope
  }: TActorPrivilegeScope & { privilegeId: string; changes: TPrivilegeChanges }): Promise<Privilege> {
    // From the primary: save writes back every field, so a lagging replica's copy would undo a change just made.
    const privilege = await this.privilegeStore.findForActor(
      { ...scope, id: privilegeId },
      { readFrom: ReadFrom.Primary }
    );
    if (!privilege) throw notFoundById(privilegeId);
    return this.privilegeStore.save(privilege.change(changes));
  }

  async deletePrivilege({ privilegeId, ...scope }: TActorPrivilegeScope & { privilegeId: string }): Promise<Privilege> {
    const privilege = await this.privilegeStore.findForActor({ ...scope, id: privilegeId });
    if (!privilege) throw notFoundById(privilegeId);
    const deleted = await this.transactionRunner.run(({ stores }) => stores.privilegeStore.deleteById(privilege.id));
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

  findPrivilege({ privilegeId, ...scope }: TActorPrivilegeScope & { privilegeId: string }): Promise<Privilege | null> {
    return this.privilegeStore.findForActor({ ...scope, id: privilegeId });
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
}
