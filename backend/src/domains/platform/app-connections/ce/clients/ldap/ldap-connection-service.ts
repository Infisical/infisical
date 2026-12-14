import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { withCache } from "@app/lib/cache/with-cache";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TLdapConnection, TLdapConnectionConfig } from "../../models/providers/ldap/ldap-connection-types";
import { DIRECTORY_MACHINE_LIST_DEFAULT_LIMIT } from "../../models/providers/ldap/ldap-directory-limits";
import {
  assertLdapProviderIsSupported,
  listDirectoryMachines,
  searchDirectoryGroups,
  TDirectoryMachine,
  withActiveDirectoryErrors
} from "./ldap-directory-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TLdapConnection>;

export class LdapConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">,
    private readonly keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">
  ) {}

  async listMachines(
    connectionId: string,
    { search, limit }: { search?: string; limit?: number },
    actor: TActorContext
  ): Promise<TDirectoryMachine[]> {
    const appConnection = await this.getAppConnection(AppConnectionProvider.LDAP, connectionId, actor);

    return withCache({
      keyStore: this.keyStore,
      key: KeyStorePrefixes.LdapDirectoryMachines(
        connectionId,
        search?.toLowerCase() ?? "",
        limit ?? DIRECTORY_MACHINE_LIST_DEFAULT_LIMIT
      ),
      ttlSeconds: KeyStoreTtls.LdapDirectoryMachinesInSeconds,
      fetcher: () =>
        listDirectoryMachines(
          { config: appConnection as unknown as TLdapConnectionConfig, search, limit },
          {
            gatewayConnectionService: this.gatewayConnectionService,
            gatewayRoutingService: this.gatewayRoutingService,
            keyStore: this.keyStore
          }
        )
    });
  }

  async listGroups(connectionId: string, { search }: { search?: string }, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.LDAP, connectionId, actor);
    assertLdapProviderIsSupported(
      appConnection.credentials.provider,
      appConnection.name,
      "Group search reads Active Directory security groups, so it requires an Active Directory connection."
    );
    return searchDirectoryGroups(
      { config: appConnection as unknown as TLdapConnectionConfig, search },
      { gatewayConnectionService: this.gatewayConnectionService, gatewayRoutingService: this.gatewayRoutingService }
    ).catch(withActiveDirectoryErrors(appConnection));
  }
}
