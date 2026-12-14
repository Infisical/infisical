import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TWindmillConnection } from "../../models/providers/windmill/windmill-connection-types";
import { listWindmillWorkspaces } from "./windmill-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TWindmillConnection>;

export class WindmillConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listWorkspaces(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Windmill, connectionId, actor);

    try {
      const workspaces = await listWindmillWorkspaces(appConnection);
      return workspaces;
    } catch (error) {
      return [];
    }
  }
}
