import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { AdcsTemplatesResult } from "@app/lib/gateway-v2/adcs-rpc";

import { AppConnection } from "../app-connection-enums";
import { ADCSConnectionMethod } from "./adcs-connection-enums";
import { executeAdcsGatewayOperation, resolveAdcsCaName } from "./adcs-connection-fns";
import { TADCSConnection, TADCSConnectionTarget } from "./adcs-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TADCSConnection>;

export const adcsConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId" | "getGatewayById">,
  gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
) => {
  const targetFor = (appConnection: TADCSConnection): TADCSConnectionTarget => {
    const { gatewayId, gatewayPoolId } = appConnection;
    // Two identical-looking branches, because each one narrows the credentials to its own method.
    if (appConnection.method === ADCSConnectionMethod.Kerberos) {
      return { gatewayId, gatewayPoolId, method: appConnection.method, credentials: appConnection.credentials };
    }
    return { gatewayId, gatewayPoolId, method: appConnection.method, credentials: appConnection.credentials };
  };

  const listCertificateTemplates = async (connectionId: string, caName: string | undefined, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.ADCS, connectionId, actor);
    const result = await executeAdcsGatewayOperation<AdcsTemplatesResult>(
      {
        ...targetFor(appConnection),
        endpoint: "/v1/templates",
        caName: await resolveAdcsCaName(caName, async () => targetFor(appConnection), {
          gatewayV2Service,
          gatewayPoolService
        })
      },
      { gatewayV2Service, gatewayPoolService }
    );
    return result.templates;
  };

  return {
    listCertificateTemplates
  };
};
