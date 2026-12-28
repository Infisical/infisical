import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, QuotaExceededError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermissionIacVariableActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IAC_VARIABLE_MAX_VALUE_BYTES, IacVariable, IacVariableCategory } from "../../models/iac-variable";
import { iacVariablesLock, TIacClock, TIacStackStore, TIacStores, TIacVariableStore } from "../dependencies";
import { decryptWithProjectKey, encryptWithProjectKey } from "../helpers/project-cipher";
import { TIacPermissionService } from "../permission/service";

// Both limits hold for a project's own variables and again for each stack's.
const MAX_VARIABLES_PER_SCOPE = 1000;
// Every job start decrypts and sends the project's values and the stack's in one answer, and every plan upload
// decrypts them again, so their total is what one request costs the server. Without it a stack could hold 1000
// values of 256 KB.
const MAX_SCOPE_VALUE_BYTES = 4 * 1024 * 1024;

const scopeNameOf = (stackId: string | null) => (stackId ? "stack" : "project");

const assertScopeTotal = (totalBytes: number, stackId: string | null) => {
  if (totalBytes > MAX_SCOPE_VALUE_BYTES) {
    const scopeName = scopeNameOf(stackId);
    throw new QuotaExceededError({
      message: `This would bring the ${scopeName}'s variable values to ${(Math.ceil((totalBytes / (1024 * 1024)) * 10) / 10).toFixed(1)} MB. A ${scopeName}'s variable values can total at most ${MAX_SCOPE_VALUE_BYTES / (1024 * 1024)} MB.`
    });
  }
};

// `value` is null for a sensitive variable: once saved, it is only ever handed to a run.
export type TIacVariableView = { variable: IacVariable; value: string | null };

// `stackId` null is the project's own variables, which every stack inherits.
type TProjectInput = { actor: TActorContext; projectId: string; stackId: string | null };

type TVariableAttributes = {
  key: string;
  category: IacVariableCategory;
  value: string;
  isSensitive: boolean;
  isHcl: boolean;
  description: string;
};

export type TIacVariableService = {
  listVariables(input: TProjectInput): Promise<TIacVariableView[]>;
  createVariable(input: TProjectInput & TVariableAttributes): Promise<TIacVariableView>;
  updateVariable(
    input: TProjectInput & { variableId: string } & Partial<TVariableAttributes>
  ): Promise<TIacVariableView>;
  deleteVariable(input: TProjectInput & { variableId: string }): Promise<IacVariable>;
};

const changeActionFor = (
  category: IacVariableCategory,
  terraformAction:
    | ProjectPermissionIacVariableActions.Create
    | ProjectPermissionIacVariableActions.Edit
    | ProjectPermissionIacVariableActions.Delete
) =>
  category === IacVariableCategory.Environment
    ? ProjectPermissionIacVariableActions.ManageEnvironment
    : terraformAction;

const assertValueSize = (value: string) => {
  if (Buffer.byteLength(value, "utf8") > IAC_VARIABLE_MAX_VALUE_BYTES) {
    throw new RuleViolationError({
      message: `A variable value cannot be larger than ${IAC_VARIABLE_MAX_VALUE_BYTES / 1024} KB`
    });
  }
};

export class IacVariableService implements TIacVariableService {
  constructor(
    private readonly variableStore: TIacVariableStore,
    private readonly stackStore: TIacStackStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly clock: TIacClock
  ) {}

  async listVariables({ actor, projectId, stackId }: TProjectInput): Promise<TIacVariableView[]> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacVariableActions.Read, subject: ProjectPermissionSub.IacVariables });
    await this.assertStackExists(projectId, stackId);
    const variables = await this.variableStore.listByScope({ projectId, stackId });
    return Promise.all(variables.map((variable) => this.view(variable, true)));
  }

  async createVariable({ actor, projectId, stackId, value, ...attributes }: TProjectInput & TVariableAttributes) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({
      action: changeActionFor(attributes.category, ProjectPermissionIacVariableActions.Create),
      subject: ProjectPermissionSub.IacVariables
    });
    assertValueSize(value);
    await this.assertStackExists(projectId, stackId);
    // Validates before the value is encrypted, so a bad key costs no KMS call.
    const variable = IacVariable.create({
      projectId,
      stackId,
      encryptedValue: Buffer.alloc(0),
      now: this.clock.now(),
      ...attributes
    });
    variable.update({
      encryptedValue: await encryptWithProjectKey(this.kmsDataKeyService, projectId, Buffer.from(value, "utf8")),
      now: this.clock.now()
    });

    await this.transactionRunner.run(async ({ stores }) => {
      // Two saves checked at once would otherwise both fit under the limits and together pass them.
      const scope = { projectId, stackId };
      await stores.locks.acquire(iacVariablesLock(scope));
      // The check above ran outside this transaction, and the stack can have been deleted since.
      if (stackId && !(await stores.stackStore.findById({ projectId, stackId }))) {
        throw new EntityNotFoundError({ message: `Stack '${stackId}' not found` });
      }
      if ((await stores.variableStore.countByScope(scope)) >= MAX_VARIABLES_PER_SCOPE) {
        throw new QuotaExceededError({
          message: `A ${scopeNameOf(stackId)} can hold at most ${MAX_VARIABLES_PER_SCOPE} variables of its own`
        });
      }
      assertScopeTotal(
        (await stores.variableStore.totalValueBytesByScope(scope)) + variable.encryptedValue.length,
        stackId
      );
      await stores.variableStore.insert(variable);
    });
    return this.view(variable, IacVariableService.canReadValues(permission));
  }

  async updateVariable({
    actor,
    projectId,
    stackId,
    variableId,
    value,
    ...changes
  }: TProjectInput & { variableId: string } & Partial<TVariableAttributes>) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    // Refuses a member who can change no variable at all before the value is encrypted.
    if (
      permission.cannot({
        action: ProjectPermissionIacVariableActions.Edit,
        subject: ProjectPermissionSub.IacVariables
      })
    ) {
      permission.assert({
        action: ProjectPermissionIacVariableActions.ManageEnvironment,
        subject: ProjectPermissionSub.IacVariables
      });
    }
    // A variable moving into or out of the environment category is an environment variable change.
    if (changes.category !== undefined) {
      permission.assert({
        action: changeActionFor(changes.category, ProjectPermissionIacVariableActions.Edit),
        subject: ProjectPermissionSub.IacVariables
      });
    }
    if (value !== undefined) assertValueSize(value);
    const encryptedValue =
      value === undefined
        ? undefined
        : await encryptWithProjectKey(this.kmsDataKeyService, projectId, Buffer.from(value, "utf8"));

    const variable = await this.transactionRunner.run(async ({ stores }) => {
      // Also orders this read after any concurrent change to the variable's category.
      const scope = { projectId, stackId };
      await stores.locks.acquire(iacVariablesLock(scope));
      const found = await stores.variableStore.findById(scope, variableId);
      if (!found) throw new EntityNotFoundError({ message: `Variable '${variableId}' not found` });
      permission.assert({
        action: changeActionFor(found.category, ProjectPermissionIacVariableActions.Edit),
        subject: ProjectPermissionSub.IacVariables
      });
      if (encryptedValue) {
        assertScopeTotal(
          (await stores.variableStore.totalValueBytesByScope(scope, variableId)) + encryptedValue.length,
          stackId
        );
      }
      found.update({ ...changes, encryptedValue, now: this.clock.now() });
      await stores.variableStore.save(found);
      return found;
    });
    return this.view(variable, IacVariableService.canReadValues(permission));
  }

  async deleteVariable({ actor, projectId, stackId, variableId }: TProjectInput & { variableId: string }) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    return this.transactionRunner.run(async ({ stores }) => {
      const scope = { projectId, stackId };
      await stores.locks.acquire(iacVariablesLock(scope));
      const variable = await stores.variableStore.findById(scope, variableId);
      if (!variable) throw new EntityNotFoundError({ message: `Variable '${variableId}' not found` });
      permission.assert({
        action: changeActionFor(variable.category, ProjectPermissionIacVariableActions.Delete),
        subject: ProjectPermissionSub.IacVariables
      });
      await stores.variableStore.delete(variable);
      return variable;
    });
  }

  // Without this, a stack that does not exist would list as empty and fail a create on its foreign key.
  private async assertStackExists(projectId: string, stackId: string | null): Promise<void> {
    if (!stackId) return;
    const stack =
      (await this.stackStore.findById({ projectId, stackId })) ??
      (await this.stackStore.findById({ projectId, stackId }, { readFrom: ReadFrom.Primary }));
    if (!stack) throw new EntityNotFoundError({ message: `Stack '${stackId}' not found` });
  }

  // A role may change variables without reading them, and gets no value back from the change.
  private static canReadValues(permission: Awaited<ReturnType<TIacPermissionService["getIacPermission"]>>) {
    return permission.can({
      action: ProjectPermissionIacVariableActions.Read,
      subject: ProjectPermissionSub.IacVariables
    });
  }

  private async view(variable: IacVariable, canRead: boolean): Promise<TIacVariableView> {
    if (variable.isSensitive || !canRead) return { variable, value: null };
    const value = await decryptWithProjectKey(this.kmsDataKeyService, variable.projectId, variable.encryptedValue);
    return { variable, value: value.toString("utf8") };
  }
}
