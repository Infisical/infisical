import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { TRootAppConnection } from "@app/hooks/api/appConnections/types/root-connection";

export enum BuildkiteConnectionMethod {
  ApiToken = "api-token"
}

export type TBuildkiteConnection = TRootAppConnection & { app: AppConnection.Buildkite } & {
  method: BuildkiteConnectionMethod.ApiToken;
  credentials: {
    apiToken: string;
  };
};
