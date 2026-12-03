import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { TRootAppConnection } from "@app/hooks/api/appConnections/types/root-connection";

export enum SentinelOneConnectionMethod {
  ApiToken = "api-token"
}

export type TSentinelOneConnection = TRootAppConnection & { app: AppConnection.SentinelOne } & {
  method: SentinelOneConnectionMethod.ApiToken;
  credentials: {
    instanceUrl: string;
    apiToken: string;
  };
};
