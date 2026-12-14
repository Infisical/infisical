import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCircleCIConnection } from "../../models/providers/circleci/circleci-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listCircleCIOrganizations } from "./circleci-connection-fns";

export class CircleciConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCircleCIConnection>(
      AppConnectionProvider.CircleCI,
      connectionId,
      actor
    );
    const organizations = await listCircleCIOrganizations(appConnection);
    return organizations;
  }
}
