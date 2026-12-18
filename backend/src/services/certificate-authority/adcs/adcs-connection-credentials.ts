import {
  ADCSConnectionMethod,
  TADCSConnectionAuth,
  TConnectionAccessService,
  AppConnectionProvider
} from "@app/domains/platform/app-connections/ce/module";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

export type TAdcsResolvedConnection = {
  gatewayId: string | null;
  gatewayPoolId: string | null;
} & TADCSConnectionAuth;

export const getAdcsConnectionCredentials = async (
  appConnectionId: string,
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "reveal" | "saveRefreshedCredentials">
): Promise<TAdcsResolvedConnection> => {
  const appConnection = await connectionAccessService.reveal(appConnectionId);
  if (!appConnection) {
    throw new NotFoundError({ message: `App connection with ID '${appConnectionId}' not found` });
  }

  if (appConnection.app !== AppConnectionProvider.ADCS) {
    throw new BadRequestError({ message: `Connection with ID '${appConnectionId}' is not an ADCS connection` });
  }

  if (!appConnection.credentials) {
    throw new BadRequestError({ message: "App connection has no stored credentials" });
  }

  const method: string = appConnection.method;
  if (method !== ADCSConnectionMethod.UsernamePassword && method !== ADCSConnectionMethod.Kerberos) {
    throw new BadRequestError({
      message: `ADCS connection with ID '${appConnectionId}' uses unsupported method '${method}'`
    });
  }

  const { credentials } = appConnection;

  return {
    method,
    credentials,
    gatewayId: appConnection.gatewayId ?? null,
    gatewayPoolId: appConnection.gatewayPoolId ?? null
  } as TAdcsResolvedConnection;
};
