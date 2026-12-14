import { AppConnectionProvider } from "./app-connection-enums";
import { KubernetesConnectionMethod } from "./providers/kubernetes/kubernetes-connection-enums";

// Methods that authenticate as the connection's gateway and store no credentials of their own.
export const isGatewayAuthenticatedConnectionMethod = (app: string, method: string) =>
  app === AppConnectionProvider.Kubernetes && method === KubernetesConnectionMethod.GatewayServiceAccount;

// Methods whose stored credentials are handed to the gateway itself, such as the token a scan sends to it. Moving
// such a connection to another gateway would hand that gateway the stored credentials, so the move needs them again.
export const requiresCredentialsOnGatewayChange = (app: string, method: string) =>
  app === AppConnectionProvider.Kubernetes && method === KubernetesConnectionMethod.ServiceAccountToken;

// A method that authenticates as its gateway can't work without one. Every Kubernetes connection needs one too:
// certificate discovery is the only feature that uses it, and its scans run on the gateway, so a Service Account Token
// connection without one could be saved but never used. Relax the Kubernetes part for that method once a feature can
// call the cluster from Infisical directly.
export const requiresGateway = (app: string, method: string) =>
  isGatewayAuthenticatedConnectionMethod(app, method) || app === AppConnectionProvider.Kubernetes;
