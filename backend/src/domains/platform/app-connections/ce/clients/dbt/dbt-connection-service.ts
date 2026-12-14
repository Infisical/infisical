import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDbtConnection } from "../../models/providers/dbt/dbt-connection-types";
import { listDbtProjects } from "./dbt-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TDbtConnection>;

export class DbtConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Dbt, connectionId, actor);
    const projects = await listDbtProjects(appConnection);
    return projects;
  }
}
