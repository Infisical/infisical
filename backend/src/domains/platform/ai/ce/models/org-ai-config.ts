import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import type { TOrgAiSettings } from "@app/domains/platform/organizations/ce/module";

// The org's AI model as callers see it.
export type TOrgAiConfigRecord = { connectionId: string; connectionName: string; model: string };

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
    private readonly connectionId: string,
    private readonly connectionName: string,
    private readonly model: string
  ) {}

  // The saved connection to look up, or null when AI is off.
  static connectionIdToLoad(settings: TOrgAiSettings | null): string | null {
    return OrgAiConfig.saved(settings)?.connectionId ?? null;
  }

  // What the org has saved, if it still works: null when AI is off, or the connection is gone, another org's or not
  // Anthropic.
  static resolve({
    orgId,
    settings,
    connection
  }: {
    orgId: string;
    settings: TOrgAiSettings | null;
    connection: TOrgAiConfigConnection | null | undefined;
  }): OrgAiConfig | null {
    const saved = OrgAiConfig.saved(settings);
    if (!saved) return null;
    if (!OrgAiConfig.isInOrg(connection, orgId) || connection.app !== AppConnectionProvider.Anthropic) return null;
    return new OrgAiConfig(connection.id, connection.name, saved.model);
  }

  static assertModelChosen(model: string | null): asserts model is string {
    if (!model) throw new RuleViolationError({ message: "Choose a model for the AI connection" });
  }

  // The connection exists in the org, and at the org level rather than in a project.
  static assertUsableConnection(
    connectionId: string,
    connection: TOrgAiConfigConnection | null | undefined,
    orgId: string
  ): asserts connection is TOrgAiConfigConnection {
    if (!OrgAiConfig.isInOrg(connection, orgId)) {
      throw new EntityNotFoundError({ message: `Could not find App Connection with ID '${connectionId}'` });
    }
    if (connection.projectId) {
      throw new RuleViolationError({
        message: `App Connection '${connection.name}' belongs to a project. The organization's AI model needs an organization-level Anthropic connection.`
      });
    }
  }

  // After the connection's models were listed from Anthropic.
  static choose({
    connection,
    model,
    offeredModelIds
  }: {
    connection: Pick<TOrgAiConfigConnection, "id" | "name">;
    model: string;
    offeredModelIds: string[];
  }): OrgAiConfig {
    if (!offeredModelIds.includes(model)) {
      throw new RuleViolationError({
        message: `Anthropic connection '${connection.name}' doesn't have access to model '${model}'`
      });
    }
    return new OrgAiConfig(connection.id, connection.name, model);
  }

  toSettings(): TOrgAiSettings {
    return { connectionId: this.connectionId, model: this.model };
  }

  toJSON(): TOrgAiConfigRecord {
    return { connectionId: this.connectionId, connectionName: this.connectionName, model: this.model };
  }

  // Both set, or AI is off.
  private static saved(settings: TOrgAiSettings | null): { connectionId: string; model: string } | null {
    return settings?.connectionId && settings.model
      ? { connectionId: settings.connectionId, model: settings.model }
      : null;
  }

  private static isInOrg(
    connection: TOrgAiConfigConnection | null | undefined,
    orgId: string
  ): connection is TOrgAiConfigConnection {
    return Boolean(connection && connection.orgId === orgId);
  }
}
