import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { TRootAppConnection } from "@app/hooks/api/appConnections/types/root-connection";

export enum ZeroSslConnectionMethod {
  ApiKey = "api-key"
}

export type TZeroSslConnection = TRootAppConnection & { app: AppConnection.ZeroSSL } & {
  method: ZeroSslConnectionMethod.ApiKey;
  credentials: {
    apiKey: string;
  };
};
