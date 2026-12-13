import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, QuotaExceededError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ProjectPermissionIacVariableActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IAC_VARIABLE_MAX_VALUE_BYTES, IacVariable, IacVariableCategory } from "../../models/iac-variable";
import { TIacCipher, TIacClock, TIacStores, TIacVariableStore } from "../dependencies";
import { TIacPermissionService } from "../permission/service";

const MAX_VARIABLES_PER_PROJECT = 1000;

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
    private readonly cipher: TIacCipher,
    private readonly clock: TIacClock
  ) {}

  async listVariables({ actor, projectId }: TProjectInput): Promise<TIacVariableView[]> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacVariableActions.Read, subject: ProjectPermissionSub.IacVariables });
    const variables = await this.variableStore.listByProjectId(projectId);
    return Promise.all(variables.map((variable) => this.view(variable)));
  }

  async createVariable({ actor, projectId, value, ...attributes }: TProjectInput & TVariableAttributes) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionIacVariableActions.Create,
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
      encryptedValue: await this.cipher.encrypt(projectId, Buffer.from(value, "utf8")),
      now: this.clock.now()
    });

    await this.transactionRunner.run(async ({ stores }) => {
      if ((await stores.variableStore.countByProjectId(projectId)) >= MAX_VARIABLES_PER_PROJECT) {
        throw new QuotaExceededError({
          message: `A project can hold at most ${MAX_VARIABLES_PER_PROJECT} variables`
        });
      }
      await stores.variableStore.insert(variable);
    });
    return this.view(variable);
  }

  async updateVariable({
    actor,
    projectId,
    variableId,
    value,
    ...changes
  }: TProjectInput & { variableId: string } & Partial<TVariableAttributes>) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacVariableActions.Edit, subject: ProjectPermissionSub.IacVariables });
    if (value !== undefined) assertValueSize(value);
    const encryptedValue =
      value === undefined ? undefined : await this.cipher.encrypt(projectId, Buffer.from(value, "utf8"));

    const variable = await this.transactionRunner.run(async ({ stores }) => {
      const found = await stores.variableStore.findById(projectId, variableId);
      if (!found) throw new EntityNotFoundError({ message: `Variable '${variableId}' not found` });
      found.update({ ...changes, encryptedValue, now: this.clock.now() });
      await stores.variableStore.save(found);
      return found;
    });
    return this.view(variable);
  }

  async deleteVariable({ actor, projectId, variableId }: TProjectInput & { variableId: string }) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionIacVariableActions.Delete,
      subject: ProjectPermissionSub.IacVariables
    });
    const variable = await this.variableStore.findById(projectId, variableId);
    if (!variable) throw new EntityNotFoundError({ message: `Variable '${variableId}' not found` });
    await this.variableStore.delete(variable);
    return variable;
  }

  private async view(variable: IacVariable): Promise<TIacVariableView> {
    if (variable.isSensitive) return { variable, value: null };
    const value = await this.cipher.decrypt(variable.projectId, variable.encryptedValue);
    return { variable, value: value.toString("utf8") };
  }
}
