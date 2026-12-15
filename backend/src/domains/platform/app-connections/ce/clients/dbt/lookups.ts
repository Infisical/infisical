import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDbtConnection } from "../../models/providers/dbt/dbt-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { DbtClient } from "./client";

/** What the dbt connection routes look up, as the actor. */
export class DbtLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDbtConnection>(AppConnectionProvider.Dbt, connectionId, actor);
    const projects = await new DbtClient(appConnection).listProjects();
    return projects;
  }
}
