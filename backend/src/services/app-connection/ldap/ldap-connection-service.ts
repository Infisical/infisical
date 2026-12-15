import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { withCache } from "@app/lib/cache/with-cache";

import { AppConnection } from "../app-connection-enums";
import { TLdapConnection, TLdapConnectionConfig } from "./ldap-connection-types";
import {
  assertLdapProviderIsSupported,
  DIRECTORY_MACHINE_LIST_DEFAULT_LIMIT,
  listDirectoryMachines,
  searchDirectoryGroups,
  TDirectoryMachine,
  withActiveDirectoryErrors
} from "./ldap-directory-fns";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TLdapConnection>;

export const ldapConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">,
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">
) => {
  const listMachines = async (
    connectionId: string,
    { search, limit }: { search?: string; limit?: number },
    actor: TActorContext
  ): Promise<TDirectoryMachine[]> => {
    const appConnection = await getAppConnection(AppConnection.LDAP, connectionId, actor);

    return withCache({
      keyStore,
      key: KeyStorePrefixes.LdapDirectoryMachines(
        connectionId,
        search?.toLowerCase() ?? "",
        limit ?? DIRECTORY_MACHINE_LIST_DEFAULT_LIMIT
      ),
      ttlSeconds: KeyStoreTtls.LdapDirectoryMachinesInSeconds,
      fetcher: () =>
        listDirectoryMachines(
          { config: appConnection as unknown as TLdapConnectionConfig, search, limit },
          { gatewayConnectionService, gatewayRoutingService, keyStore }
        )
    });
  };

  const listGroups = async (connectionId: string, { search }: { search?: string }, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.LDAP, connectionId, actor);
    assertLdapProviderIsSupported(
      appConnection.credentials.provider,
      appConnection.name,
      "Group search reads Active Directory security groups, so it requires an Active Directory connection."
    );
    return searchDirectoryGroups(
      { config: appConnection as unknown as TLdapConnectionConfig, search },
      { gatewayConnectionService, gatewayRoutingService }
    ).catch(withActiveDirectoryErrors(appConnection));
  };

  return {
    listMachines,
    listGroups
  };
};
