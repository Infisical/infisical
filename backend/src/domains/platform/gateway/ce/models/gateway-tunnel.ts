export enum GatewayProxyProtocol {
  Http = "http",
  Tcp = "tcp",
  Ping = "ping",
  Health = "health",
  Pam = "pam",
  PamRdpBrowser = "pam-rdp-browser",
  PamSessionCancellation = "pam-session-cancellation",
  Pkcs11 = "pkcs11",
  Adcs = "adcs",
  Discovery = "discovery",
  ConnectionTest = "connection-test",
  WinRm = "winrm",
  Sql = "sql"
}

export enum GatewayHttpProxyActions {
  InjectGatewayK8sServiceAccountToken = "inject-k8s-sa-auth-token",
  UseGatewayK8sServiceAccount = "use-k8s-sa"
}

export type TGatewayV2ConnectionDetails = {
  gatewayId: string;
  directAddress?: string;
  relayHost?: string;
  gateway: {
    clientCertificate: string;
    clientPrivateKey: string;
    serverCertificateChain: string;
  };
  relay?: {
    clientCertificate: string;
    clientPrivateKey: string;
    serverCertificateChain: string;
  };
};

export const HEARTBEAT_BUFFER_SECONDS = 30;
export const DEFAULT_HEARTBEAT_TTL = 1800; // 30 minutes — fallback for old gateways that don't report their interval

export const GATEWAY_ROUTING_INFO_OID = "1.3.6.1.4.1.12345.100.1";
export const GATEWAY_ACTOR_OID = "1.3.6.1.4.1.12345.100.2";
export const PAM_INFO_OID = "1.3.6.1.4.1.12345.100.3";

export const GATEWAY_IDENTITY_URI_PREFIX = "urn:infisical:gateway:";

export enum GatewayTransport {
  Direct = "direct",
  Relay = "relay"
}

/**
 * A gateway id that resolves to no gateway is never safe to treat as "no gateway configured": the
 * resource is pinned to it, so dialling the target directly would bypass the network boundary the
 * gateway exists to enforce. Callers raise it instead, keeping whatever status that site already
 * used — 404 on the dial and ownership paths, 400 where the id arrived as a field on a patch.
 *
 * The most likely reason a caller lands here is a resource still pointing at a legacy gateway.
 * Those rows are retained but no longer read, and there is no in-place upgrade for one, so the
 * message names that outcome and asks for a new gateway rather than implying the old id can be
 * recovered.
 */
export const getMissingGatewayMessage = (gatewayId: string) =>
  `Gateway with ID '${gatewayId}' was not found. It was either deleted, or created on the legacy gateway system, which is no longer supported. Deploy a new gateway under Organization Settings > Networking and select it on this resource, or remove the gateway to connect directly.`;

/**
 * Used where the resource is known to point at a legacy gateway, so the message can state the
 * cause outright instead of offering it as one possibility.
 */
export const getRetiredGatewayMessage = (resourceDescription: string) =>
  `${resourceDescription} is attached to a gateway created on the legacy gateway system, which is no longer supported. Deploy a new gateway under Organization Settings > Networking and select it, or remove the gateway to connect directly.`;
