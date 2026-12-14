import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDbtConnection } from "../../models/providers/dbt/dbt-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listDbtProjects } from "./dbt-connection-fns";

export class DbtConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDbtConnection>(AppConnectionProvider.Dbt, connectionId, actor);
    const projects = await listDbtProjects(appConnection);
    return projects;
  }
}
