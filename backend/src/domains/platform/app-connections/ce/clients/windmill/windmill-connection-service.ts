import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TWindmillConnection } from "../../models/providers/windmill/windmill-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listWindmillWorkspaces } from "./windmill-connection-fns";

export class WindmillConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listWorkspaces(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TWindmillConnection>(
      AppConnectionProvider.Windmill,
      connectionId,
      actor
    );

    try {
      const workspaces = await listWindmillWorkspaces(appConnection);
      return workspaces;
    } catch (error) {
      return [];
    }
  }
}
