import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TSnowflakeConnection } from "../../models/providers/snowflake/snowflake-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { SnowflakeClient } from "./client";

/** What the Snowflake connection routes look up, as the actor. */
export class SnowflakeLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listDatabases(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSnowflakeConnection>(
      AppConnectionProvider.Snowflake,
      connectionId,
      actor
    );
    return new SnowflakeClient(appConnection).listDatabases();
  }

  async listSchemas(connectionId: string, database: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSnowflakeConnection>(
      AppConnectionProvider.Snowflake,
      connectionId,
      actor
    );
    return new SnowflakeClient(appConnection).listSchemas(database);
  }

  async listUsers(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSnowflakeConnection>(
      AppConnectionProvider.Snowflake,
      connectionId,
      actor
    );
    return new SnowflakeClient(appConnection).listUsers();
  }
}
