import type { TKubernetesRequestExecutor } from "@app/domains/platform/resource-auth/ce/module";
import type { TGatewayV2ConnectionDetails } from "@app/lib/gateway-v2/types";

// Seams over the network calls GatewayService and KubernetesGatewayReviewService make, implemented in ee/clients/.

// Sends the health probe through a fresh tunnel and returns the gateway's raw reply. Tunnel failures propagate as
// withGatewayV2Proxy raised them, so failover can still tell a transport error apart.
export type TGatewayProbeClient = {
  probe(connectionDetails: TGatewayV2ConnectionDetails): Promise<string>;
};

// The Kubernetes API server address baked into the client certificate, and the executor that tunnels to it. Both
// derive the target from resolveTarget, so the certificate and the request always agree.
export type TKubernetesTunnelClient = {
  resolveTarget(kubernetesHost?: string): { targetHost: string; targetPort: number };
  buildExecutor(input: {
    connectionDetails: TGatewayV2ConnectionDetails;
    // Omitted in gateway review mode, where the gateway calls its own API server.
    kubernetesHost?: string;
    caCertificate?: string;
    verifyTlsCertificate?: boolean;
  }): TKubernetesRequestExecutor;
};

// Parses an agent's direct address and refuses one Infisical must not dial (DNS lookup). RuleViolationError with the
// legacy messages.
export type THostValidationClient = {
  assertDirectAddressDialable(directAddress: string): Promise<void>;
};
