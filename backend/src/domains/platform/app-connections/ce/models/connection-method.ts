import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "./app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "./app-connection-maps";
import { getAppConnectionMethodName } from "./app-connection-method-names";
import { TAppConnection } from "./app-connection-types";
import { GatewayRoute } from "./gateway-route";
import { GitHubConnectionMethod } from "./providers/github/github-connection-enums";
import { KubernetesConnectionMethod } from "./providers/kubernetes/kubernetes-connection-enums";

/** What a provider and auth method together require of a connection. */
export class ConnectionMethod {
  private constructor(
    readonly provider: AppConnectionProvider,
    readonly method: string
  ) {}

  static of(provider: AppConnectionProvider, method: string) {
    return new ConnectionMethod(provider, method);
  }

  /** These store no credentials of their own. */
  get authenticatesAsGateway() {
    return (
      this.provider === AppConnectionProvider.Kubernetes &&
      this.method === KubernetesConnectionMethod.GatewayServiceAccount
    );
  }

  /** The stored creds go to the gateway itself, so moving to another gateway means re-entering them. */
  get handsCredentialsToGateway() {
    return (
      this.provider === AppConnectionProvider.Kubernetes &&
      this.method === KubernetesConnectionMethod.ServiceAccountToken
    );
  }

  // Every Kubernetes connection needs one: cert discovery is the only user and it scans from the gateway. Relax this
  // for Service Account Token once something calls the cluster from Infisical directly.
  get requiresGateway() {
    return this.authenticatesAsGateway || this.provider === AppConnectionProvider.Kubernetes;
  }

  get usesGitHubApp() {
    return this.provider === AppConnectionProvider.GitHub && this.method === GitHubConnectionMethod.App;
  }

  get providerName() {
    return APP_CONNECTION_NAME_MAP[this.provider];
  }

  get methodName() {
    return getAppConnectionMethodName(this.method as TAppConnection["method"]);
  }

  /** For a connection being created: refuses one without the gateway its method needs. */
  assertRoutable(route: GatewayRoute) {
    if (!this.requiresGateway || !route.isDirect) return;
    throw new RuleViolationError({
      message: this.authenticatesAsGateway
        ? `${this.providerName} Connections that use the ${this.methodName} method authenticate as their gateway. Set gatewayId or gatewayPoolId.`
        : `${this.providerName} Connections need a gateway to reach the service they connect to. Set gatewayId or gatewayPoolId to a gateway that can reach it.`
    });
  }
}
