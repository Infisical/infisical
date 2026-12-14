import { AppConnectionProvider } from "./app-connection-enums";
import { KubernetesConnectionMethod } from "./providers/kubernetes/kubernetes-connection-enums";

// These store no credentials of their own.
export const isGatewayAuthenticatedConnectionMethod = (app: string, method: string) =>
  app === AppConnectionProvider.Kubernetes && method === KubernetesConnectionMethod.GatewayServiceAccount;

// The stored creds go to the gateway itself, so moving to another gateway means re-entering them.
export const requiresCredentialsOnGatewayChange = (app: string, method: string) =>
  app === AppConnectionProvider.Kubernetes && method === KubernetesConnectionMethod.ServiceAccountToken;

// Every Kubernetes connection needs one: cert discovery is the only user and it scans from the gateway. Relax this
// for Service Account Token once something calls the cluster from Infisical directly.
export const requiresGateway = (app: string, method: string) =>
  isGatewayAuthenticatedConnectionMethod(app, method) || app === AppConnectionProvider.Kubernetes;
