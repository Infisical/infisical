import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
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
    private readonly gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">,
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
            gatewayV2Service: this.gatewayV2Service,
            gatewayPoolService: this.gatewayPoolService,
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
      { gatewayV2Service: this.gatewayV2Service, gatewayPoolService: this.gatewayPoolService }
    ).catch(withActiveDirectoryErrors(appConnection));
  }
}
