import { TActorContext } from "@app/domains/lib/actor-context";
import {
  AdcsTemplatesResult,
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";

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
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
    >,
    private readonly gatewayReadService: Pick<TGatewayReadService, "getGatewayById">,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listCertificateTemplates(connectionId: string, caName: string | undefined, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.ADCS, connectionId, actor);
    const result = await executeAdcsGatewayOperation<AdcsTemplatesResult>(
      {
        ...targetFor(appConnection),
        endpoint: "/v1/templates",
        caName: await resolveAdcsCaName(caName, async () => targetFor(appConnection), {
          gatewayConnectionService: this.gatewayConnectionService,
          gatewayReadService: this.gatewayReadService,
          gatewayRoutingService: this.gatewayRoutingService
        })
      },
      {
        gatewayConnectionService: this.gatewayConnectionService,
        gatewayReadService: this.gatewayReadService,
        gatewayRoutingService: this.gatewayRoutingService
      }
    );
    return result.templates;
  }
}
