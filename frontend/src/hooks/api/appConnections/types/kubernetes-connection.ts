import { AppConnection } from "../enums";
import { TRootAppConnection } from "./root-connection";

export enum KubernetesConnectionMethod {
  GatewayServiceAccount = "gateway-service-account",
  ServiceAccountToken = "service-account-token"
}

export type TKubernetesConnection = TRootAppConnection & { app: AppConnection.Kubernetes } & (
    | {
        method: KubernetesConnectionMethod.GatewayServiceAccount;
        credentials: Record<string, never>;
      }
    | {
        method: KubernetesConnectionMethod.ServiceAccountToken;
        credentials: {
          url: string;
          token?: string;
          sslRejectUnauthorized?: boolean;
          sslCertificate?: string;
        };
      }
  );
