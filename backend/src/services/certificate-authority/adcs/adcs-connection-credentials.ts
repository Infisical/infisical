import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { ADCSConnectionMethod, TADCSConnectionAuth } from "@app/services/app-connection/adcs";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnectionCredentials } from "@app/services/app-connection/app-connection-fns";

export type TAdcsResolvedConnection = {
  gatewayId: string | null;
  gatewayPoolId: string | null;
} & TADCSConnectionAuth;

export const getAdcsConnectionCredentials = async (
  appConnectionId: string,
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">,
  kmsDataKeyService: TKmsDataKeyService
): Promise<TAdcsResolvedConnection> => {
  const appConnection = await appConnectionDAL.findById(appConnectionId);
  if (!appConnection) {
    throw new NotFoundError({ message: `App connection with ID '${appConnectionId}' not found` });
  }

  if (appConnection.app !== AppConnection.ADCS) {
    throw new BadRequestError({ message: `Connection with ID '${appConnectionId}' is not an ADCS connection` });
  }

  if (!appConnection.encryptedCredentials) {
    throw new BadRequestError({ message: "App connection has no stored credentials" });
  }

  const { method } = appConnection;
  if (method !== ADCSConnectionMethod.UsernamePassword && method !== ADCSConnectionMethod.Kerberos) {
    throw new BadRequestError({
      message: `ADCS connection with ID '${appConnectionId}' uses unsupported method '${method}'`
    });
  }

  const credentials = await decryptAppConnectionCredentials({
    orgId: appConnection.orgId,
    kmsDataKeyService,
    encryptedCredentials: appConnection.encryptedCredentials,
    projectId: appConnection.projectId
  });

  return {
    method,
    credentials,
    gatewayId: appConnection.gatewayId ?? null,
    gatewayPoolId: appConnection.gatewayPoolId ?? null
  } as TAdcsResolvedConnection;
};
