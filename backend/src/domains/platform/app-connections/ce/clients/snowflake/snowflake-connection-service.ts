import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TSnowflakeConnection } from "../../models/providers/snowflake/snowflake-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listSnowflakeDatabases, listSnowflakeSchemas, listSnowflakeUsers } from "./snowflake-connection-fns";

export class SnowflakeConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listDatabases(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSnowflakeConnection>(
      AppConnectionProvider.Snowflake,
      connectionId,
      actor
    );
    return listSnowflakeDatabases(appConnection.credentials);
  }

  async listSchemas(connectionId: string, database: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSnowflakeConnection>(
      AppConnectionProvider.Snowflake,
      connectionId,
      actor
    );
    return listSnowflakeSchemas(appConnection.credentials, database);
  }

  async listUsers(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSnowflakeConnection>(
      AppConnectionProvider.Snowflake,
      connectionId,
      actor
    );
    return listSnowflakeUsers(appConnection.credentials);
  }
}
