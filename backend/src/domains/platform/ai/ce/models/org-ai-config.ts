import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

// The org's AI model as callers see it.
export type TOrgAiModel = { connectionId: string; connectionName: string; model: string };

export type TOrgAiConfigRecord = TOrgAiModel & { orgId: string };

// What the org row stores; both null when AI is off.
export type TOrgAiConfigSettings = { connectionId: string | null; model: string | null };

// The parts of an App Connection the config rules read.
export type TOrgAiConfigConnection = {
  id: string;
  name: string;
  orgId: string;
  app: string;
  projectId?: string | null;
};

// The org's AI model: an org-level Anthropic connection and a model it can use. The rules run in the order the API has
// always refused in, so a client sees the same first error.
export class OrgAiConfig {
  private constructor(
    private readonly orgIdValue: string,
    private readonly connectionIdValue: string,
    private readonly connectionNameValue: string,
    private readonly modelValue: string
  ) {}

  static restore({ orgId, connectionId, connectionName, model }: TOrgAiConfigRecord): OrgAiConfig {
    return new OrgAiConfig(orgId, connectionId, connectionName, model);
  }

  // What the org has saved, if it still works: null when AI is off, or the connection is gone, another org's or not
  // Anthropic.
  static resolve({
    orgId,
    settings,
    connection
  }: {
    orgId: string;
    settings: TOrgAiConfigSettings | null;
    connection: TOrgAiConfigConnection | null | undefined;
  }): OrgAiConfig | null {
    if (!settings?.connectionId || !settings.model) return null;
    if (!connection || connection.orgId !== orgId || connection.app !== AppConnectionProvider.Anthropic) return null;
    return new OrgAiConfig(orgId, connection.id, connection.name, settings.model);
  }

  static assertModelChosen(model: string | null): asserts model is string {
    if (!model) throw new RuleViolationError({ message: "Choose a model for the AI connection" });
  }

  static assertConnectionInOrg(
    connectionId: string,
    connection: TOrgAiConfigConnection | null | undefined,
    orgId: string
  ): asserts connection is TOrgAiConfigConnection {
    if (!connection || connection.orgId !== orgId) {
      throw new EntityNotFoundError({ message: `Could not find App Connection with ID '${connectionId}'` });
    }
  }

  static assertOrgLevel(connection: TOrgAiConfigConnection): void {
    if (connection.projectId) {
      throw new RuleViolationError({
        message: `App Connection '${connection.name}' belongs to a project. The organization's AI model needs an organization-level Anthropic connection.`
      });
    }
  }

  // After the connection's models were listed from Anthropic.
  static choose({
    orgId,
    connection,
    model,
    offeredModelIds
  }: {
    orgId: string;
    connection: Pick<TOrgAiConfigConnection, "id" | "name">;
    model: string;
    offeredModelIds: string[];
  }): OrgAiConfig {
    if (!offeredModelIds.includes(model)) {
      throw new RuleViolationError({
        message: `Anthropic connection '${connection.name}' doesn't have access to model '${model}'`
      });
    }
    return new OrgAiConfig(orgId, connection.id, connection.name, model);
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get connectionId(): string {
    return this.connectionIdValue;
  }

  get connectionName(): string {
    return this.connectionNameValue;
  }

  get model(): string {
    return this.modelValue;
  }

  toSettings(): TOrgAiConfigSettings {
    return { connectionId: this.connectionIdValue, model: this.modelValue };
  }

  toModel(): TOrgAiModel {
    return { connectionId: this.connectionIdValue, connectionName: this.connectionNameValue, model: this.modelValue };
  }

  toJSON(): TOrgAiConfigRecord {
    return { orgId: this.orgIdValue, ...this.toModel() };
  }
}
