import { randomUUID } from "node:crypto";

import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import type { AppConnectionProvider, TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";

export type TFakeConnection = {
  id: string;
  orgId: string;
  // Null for a connection every project of the org can use.
  projectId: string | null;
  name: string;
  app: AppConnectionProvider;
  credentials: Record<string, unknown>;
};

type TConnectionAccessMethod = "connectForProject" | "reveal" | "findById" | "findByIds";

const summarize = ({ credentials, ...summary }: TFakeConnection) => summary;

// The connection methods Secret Scanning calls. It checks the connection's org, project and provider like the real one,
// but not the actor's permission: set `connectFailure` for an actor who may not use it.
export class FakeConnectionAccessService implements Pick<TConnectionAccessService, TConnectionAccessMethod> {
  readonly connections = new Map<string, TFakeConnection>();

  readonly calls: { method: TConnectionAccessMethod; ids: string[]; options?: TReadOptions }[] = [];

  connectFailure: Error | null = null;

  revealFailure: Error | null = null;

  add(connection: Pick<TFakeConnection, "orgId" | "app"> & Partial<TFakeConnection>): TFakeConnection {
    const id = connection.id ?? randomUUID();
    const added = { name: `connection-${id}`, projectId: null, credentials: {}, ...connection, id };
    this.connections.set(id, added);
    return added;
  }

  connectForProject = (async (
    provider: AppConnectionProvider,
    { connectionId, projectId }: { connectionId: string; projectId: string },
    actor: TActorContext
  ) => {
    this.calls.push({ method: "connectForProject", ids: [connectionId] });
    if (this.connectFailure) throw this.connectFailure;

    const connection = this.connections.get(connectionId);
    if (!connection || connection.orgId !== actor.org.id) {
      throw new EntityNotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });
    }
    if (connection.projectId && connection.projectId !== projectId) {
      throw new RuleViolationError({ message: "The connection belongs to another project" });
    }
    if (connection.app !== provider) throw new RuleViolationError({ message: `The connection is not for ${provider}` });
    return connection;
  }) as unknown as TConnectionAccessService["connectForProject"];

  reveal = (async (id: string, options?: TReadOptions) => {
    this.calls.push({ method: "reveal", ids: [id], options });
    if (this.revealFailure) throw this.revealFailure;
    return this.connections.get(id) ?? null;
  }) as unknown as TConnectionAccessService["reveal"];

  findById = (async (id: string, options?: TReadOptions) => {
    this.calls.push({ method: "findById", ids: [id], options });
    const connection = this.connections.get(id);
    return connection && summarize(connection);
  }) as unknown as TConnectionAccessService["findById"];

  findByIds = (async (
    ids: string[],
    { orgId, provider }: { orgId?: string; provider?: AppConnectionProvider } = {},
    options?: TReadOptions
  ) => {
    this.calls.push({ method: "findByIds", ids, options });
    return ids
      .flatMap((id) => this.connections.get(id) ?? [])
      .filter((connection) => (!orgId || connection.orgId === orgId) && (!provider || connection.app === provider))
      .map(summarize);
  }) as unknown as TConnectionAccessService["findByIds"];
}
