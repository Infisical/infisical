import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCircleCIConnection } from "../../models/providers/circleci/circleci-connection-types";
import { listCircleCIOrganizations } from "./circleci-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TCircleCIConnection>;

export class CircleciConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.CircleCI, connectionId, actor);
    const organizations = await listCircleCIOrganizations(appConnection);
    return organizations;
  }
}
