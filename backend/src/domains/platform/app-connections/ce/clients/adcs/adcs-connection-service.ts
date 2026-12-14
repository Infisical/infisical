import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { AdcsTemplatesResult } from "@app/lib/gateway-v2/adcs-rpc";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ADCSConnectionMethod } from "../../models/providers/adcs/adcs-connection-enums";
import { TADCSConnection, TADCSConnectionTarget } from "../../models/providers/adcs/adcs-connection-types";
import { executeAdcsGatewayOperation, resolveAdcsCaName } from "./adcs-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TADCSConnection>;

const targetFor = (appConnection: TADCSConnection): TADCSConnectionTarget => {
  const { gatewayId, gatewayPoolId } = appConnection;
  // Two identical-looking branches, because each one narrows the credentials to its own method.
  if (appConnection.method === ADCSConnectionMethod.Kerberos) {
    return { gatewayId, gatewayPoolId, method: appConnection.method, credentials: appConnection.credentials };
  }
  return { gatewayId, gatewayPoolId, method: appConnection.method, credentials: appConnection.credentials };
};

export class AdcsConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayV2Service: Pick<
      TGatewayV2ServiceFactory,
      "getPlatformConnectionDetailsByGatewayId" | "getGatewayById"
    >,
    private readonly gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
  ) {}

  async listCertificateTemplates(connectionId: string, caName: string | undefined, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.ADCS, connectionId, actor);
    const result = await executeAdcsGatewayOperation<AdcsTemplatesResult>(
      {
        ...targetFor(appConnection),
        endpoint: "/v1/templates",
        caName: await resolveAdcsCaName(caName, async () => targetFor(appConnection), {
          gatewayV2Service: this.gatewayV2Service,
          gatewayPoolService: this.gatewayPoolService
        })
      },
      { gatewayV2Service: this.gatewayV2Service, gatewayPoolService: this.gatewayPoolService }
    );
    return result.templates;
  }
}
