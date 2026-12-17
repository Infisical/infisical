import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { TRootAppConnection } from "@app/hooks/api/appConnections/types/root-connection";

export enum GitHubIacConnectionMethod {
  App = "github-app"
}

export type TGitHubIacConnection = TRootAppConnection & { app: AppConnection.GitHubIac } & {
  method: GitHubIacConnectionMethod.App;
  credentials: {
    code: string;
    installationId: string;
  };
};
