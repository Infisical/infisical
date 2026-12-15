import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, QuotaExceededError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermissionIacVariableActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IAC_VARIABLE_MAX_VALUE_BYTES, IacVariable, IacVariableCategory } from "../../models/iac-variable";
import { iacVariablesLock, TIacClock, TIacStores, TIacVariableStore } from "../dependencies";
import { decryptWithProjectKey, encryptWithProjectKey } from "../helpers/project-cipher";
import { TIacPermissionService } from "../permission/service";

const MAX_VARIABLES_PER_PROJECT = 1000;
// Every job start decrypts and sends all of a project's values in one answer, and every plan upload decrypts them
// again, so their total is what one request costs the server. Without it a project could hold 1000 values of 256 KB.
const MAX_PROJECT_VALUE_BYTES = 4 * 1024 * 1024;

const assertProjectTotal = (totalBytes: number) => {
  if (totalBytes > MAX_PROJECT_VALUE_BYTES) {
    throw new QuotaExceededError({
      message: `This would bring the project's variable values to ${(Math.ceil((totalBytes / (1024 * 1024)) * 10) / 10).toFixed(1)} MB. A project's variable values can total at most ${MAX_PROJECT_VALUE_BYTES / (1024 * 1024)} MB.`
    });
  }
};

// `value` is null for a sensitive variable: once saved, it is only ever handed to a run.
export type TIacVariableView = { variable: IacVariable; value: string | null };

type TProjectInput = { actor: TActorContext; projectId: string };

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
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly clock: TIacClock
  ) {}

  async listVariables({ actor, projectId }: TProjectInput): Promise<TIacVariableView[]> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacVariableActions.Read, subject: ProjectPermissionSub.IacVariables });
    const variables = await this.variableStore.listByProjectId(projectId);
    return Promise.all(variables.map((variable) => this.view(variable, true)));
  }

  async createVariable({ actor, projectId, value, ...attributes }: TProjectInput & TVariableAttributes) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({
      action: changeActionFor(attributes.category, ProjectPermissionIacVariableActions.Create),
      subject: ProjectPermissionSub.IacVariables
    });
    assertValueSize(value);
    // Validates before the value is encrypted, so a bad key costs no KMS call.
    const variable = IacVariable.create({
      projectId,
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
      await stores.locks.acquire(iacVariablesLock(projectId));
      if ((await stores.variableStore.countByProjectId(projectId)) >= MAX_VARIABLES_PER_PROJECT) {
        throw new QuotaExceededError({
          message: `A project can hold at most ${MAX_VARIABLES_PER_PROJECT} variables`
        });
      }
      assertProjectTotal(
        (await stores.variableStore.totalValueBytesByProjectId(projectId)) + variable.encryptedValue.length
      );
      await stores.variableStore.insert(variable);
    });
    return this.view(variable, IacVariableService.canReadValues(permission));
  }

  async updateVariable({
    actor,
    projectId,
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
      await stores.locks.acquire(iacVariablesLock(projectId));
      const found = await stores.variableStore.findById(projectId, variableId);
      if (!found) throw new EntityNotFoundError({ message: `Variable '${variableId}' not found` });
      permission.assert({
        action: changeActionFor(found.category, ProjectPermissionIacVariableActions.Edit),
        subject: ProjectPermissionSub.IacVariables
      });
      if (encryptedValue) {
        assertProjectTotal(
          (await stores.variableStore.totalValueBytesByProjectId(projectId, variableId)) + encryptedValue.length
        );
      }
      found.update({ ...changes, encryptedValue, now: this.clock.now() });
      await stores.variableStore.save(found);
      return found;
    });
    return this.view(variable, IacVariableService.canReadValues(permission));
  }

  async deleteVariable({ actor, projectId, variableId }: TProjectInput & { variableId: string }) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.acquire(iacVariablesLock(projectId));
      const variable = await stores.variableStore.findById(projectId, variableId);
      if (!variable) throw new EntityNotFoundError({ message: `Variable '${variableId}' not found` });
      permission.assert({
        action: changeActionFor(variable.category, ProjectPermissionIacVariableActions.Delete),
        subject: ProjectPermissionSub.IacVariables
      });
      await stores.variableStore.delete(variable);
      return variable;
    });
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
