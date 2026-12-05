import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { TRootAppConnection } from "@app/hooks/api/appConnections/types/root-connection";

export enum ConvexConnectionMethod {
  PersonalAccessToken = "personal-access-token",
  AdminKey = "admin-key"
}

export type TConvexConnection = TRootAppConnection & { app: AppConnection.Convex } & (
    | {
        method: ConvexConnectionMethod.PersonalAccessToken;
        credentials: {
          accessToken: string;
          instanceUrl?: string;
        };
      }
    | {
        method: ConvexConnectionMethod.AdminKey;
        credentials: {
          deploymentUrl: string;
          adminKey: string;
        };
      }
  );
