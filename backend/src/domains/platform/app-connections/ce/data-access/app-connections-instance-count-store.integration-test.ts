import { TableName } from "@app/db/schemas";
import { poolStoreConnection, ReadFrom } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AppConnection } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { ConnectionScope } from "../models/connection-scope";
import { GatewayRoute } from "../models/gateway-route";
import { AppConnectionStore } from "./app-connection-store";
import { AppConnectionsInstanceCountStore } from "./app-connections-instance-count-store";

describe("AppConnectionsInstanceCountStore", () => {
  const h = setupIntegration({ freshDatabase: true });

  test("should count every org's connections, including those of projects waiting to be deleted", async () => {
    // Setup
    const connection = poolStoreConnection(h.db);
    const connections = new AppConnectionStore(connection);
    const insert = (name: string, orgId: string, projectId?: string) =>
      connections.insert(
        AppConnection.create({
          name,
          provider: AppConnectionProvider.Anthropic,
          method: "api-key",
          scope: ConnectionScope.of({ orgId, projectId }),
          route: GatewayRoute.of({}),
          encryptedCredentials: Buffer.from("{}"),
          encryptedConfiguration: null
        })
      );
    const [first, second] = [await h.factories.organization(), await h.factories.organization()];
    const { project } = await h.factories.project({ orgId: first.id, environments: [] });
    await insert("org-wide", first.id);
    await insert("in-project", first.id, project.id);
    await insert("other-org", second.id);
    await h.db(TableName.Project).where({ id: project.id }).update({ deleteAfter: new Date() });

    // Action
    const counts = await new AppConnectionsInstanceCountStore(connection).getInstanceCounts({
      readFrom: ReadFrom.Primary
    });

    // Assert
    expect(counts).toEqual({ appConnections: 3 });
  });
});
