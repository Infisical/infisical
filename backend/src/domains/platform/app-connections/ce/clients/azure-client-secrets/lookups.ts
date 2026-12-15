import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAzureClientSecretsConnection } from "../../models/providers/azure-client-secrets/azure-client-secrets-connection-types";
import { TConnectAppConnection, TRefreshedCredentialsWriter } from "../../services/dependencies";
import { AzureClientSecretsClient } from "./client";

/** What the Azure Client Secrets connection routes look up, as the actor. */
export class AzureClientSecretsLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">
  ) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAzureClientSecretsConnection>(
      AppConnectionProvider.AzureClientSecrets,
      connectionId,
      actor
    );

    const apps = await new AzureClientSecretsClient(appConnection, {
      connectionAccessService: this.connectionAccessService,
      instanceConfigService: this.instanceConfigService,
      oidcIssuerService: this.oidcIssuerService
    }).listRegisteredApps();

    return apps.map((app) => ({
      id: app.id,
      name: app.displayName,
      appId: app.appId
    }));
  }
}
