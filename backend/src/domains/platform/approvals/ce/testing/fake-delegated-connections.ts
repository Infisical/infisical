import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AppConnectionProvider,
  TAppConnection,
  TConnectionAccessService
} from "@app/domains/platform/app-connections/ce/module";

type TFakeConnection = { id: string; orgId: string; app: AppConnectionProvider };

// The connection reads delegated approval and auto-approval make, over a map a test fills. Plans allow every provider
// unless a test lists the org in refusedOrgs.
export class FakeDelegatedConnections implements Pick<
  TConnectionAccessService,
  | "connectForProject"
  | "within"
  | "assertProviderOnPlan"
  | "revealMany"
  | "findById"
  | "findByIds"
  | "listAvailable"
  | "reveal"
> {
  readonly connections = new Map<string, TFakeConnection>();

  readonly refusedOrgs = new Set<string>();

  add(connection: TFakeConnection): TFakeConnection {
    this.connections.set(connection.id, connection);
    return connection;
  }

  connectForProject = (async (_app: AppConnectionProvider, { connectionId }: { connectionId: string }) =>
    this.connections.get(connectionId)) as unknown as TConnectionAccessService["connectForProject"];

  within = (() => ({
    findById: async (id: string) => this.connections.get(id)
  })) as unknown as TConnectionAccessService["within"];

  assertProviderOnPlan = async (_provider: AppConnectionProvider, orgId: string, refusal: string) => {
    if (this.refusedOrgs.has(orgId)) throw new RuleViolationError({ message: refusal });
  };

  revealMany = (async (ids: string[]) =>
    ids.flatMap((id) => {
      const connection = this.connections.get(id);
      return connection ? [connection as unknown as TAppConnection] : [];
    })) as unknown as TConnectionAccessService["revealMany"];

  findById = (async (id: string) =>
    this.connections.get(id) ?? null) as unknown as TConnectionAccessService["findById"];

  findByIds = (async (ids: string[]) =>
    ids.flatMap((id) => {
      const connection = this.connections.get(id);
      return connection ? [connection] : [];
    })) as unknown as TConnectionAccessService["findByIds"];

  reveal = (async (id: string) => this.connections.get(id) ?? null) as unknown as TConnectionAccessService["reveal"];

  listAvailable = (async () => []) as unknown as TConnectionAccessService["listAvailable"];
}
