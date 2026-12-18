import * as x509 from "@peculiar/x509";

import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import {
  createSerialNumber,
  getNotAfterWithClockSkew,
  getNotBeforeWithClockSkew,
  keyAlgorithmToAlgCfg
} from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto";
import { CertExtendedKeyUsage, CertKeyAlgorithm, CertKeyUsage } from "@app/services/certificate/certificate-types";

import { GatewayConfigNotFoundError } from "../../../ce/models/gateway-config-not-found-error";
import { GatewayTransports } from "../../../ce/models/gateway-transport";
import {
  GATEWAY_ACTOR_OID,
  GATEWAY_ROUTING_INFO_OID,
  PAM_INFO_OID,
  TGatewayAgent,
  TGatewayConnectionService,
  TGatewayProxyOptions,
  TGatewayProxyServer,
  TGatewayV2ConnectionDetails,
  TGatewayWithOrgName,
  TGetPamConnectionDetailsInput,
  TGetPlatformConnectionDetailsInput
} from "../../../ce/services/dependencies";
import { TGatewayStore, TGatewayTunnelClient, TRelayCredentialIssuer } from "../dependencies";
import { constructPemChain } from "../helpers/pem-chain";
import { TOrgGatewayCaService, TOrgGatewayClientIssuanceCas } from "../org-gateway-ca/service";

const PLATFORM_CERT_TTL_MS = 5 * 60 * 1000;

// Signs a short-lived client certificate with the org's gateway client CA. The extensions carry where the tunnel may go
// and who opened it; the gateway trusts nothing about either from the request itself.
const issueClientCertificate = async ({
  cas,
  orgId,
  gatewayId,
  actorType,
  ttlMs,
  extensions
}: {
  cas: TOrgGatewayClientIssuanceCas;
  orgId: string;
  gatewayId: string;
  actorType: string;
  ttlMs: number;
  extensions: x509.Extension[];
}) => {
  const alg = keyAlgorithmToAlgCfg(CertKeyAlgorithm.RSA_2048);
  const rootCaCert = new x509.X509Certificate(new Uint8Array(cas.rootGatewayCaCertificate));
  const clientCaCert = new x509.X509Certificate(new Uint8Array(cas.gatewayClientCaCertificate));
  const serverCaCert = new x509.X509Certificate(new Uint8Array(cas.gatewayServerCaCertificate));

  const clientCaKey = await crypto.nativeCrypto.subtle.importKey(
    "pkcs8",
    crypto.nativeCrypto
      .createPrivateKey({ key: cas.gatewayClientCaPrivateKey, format: "der", type: "pkcs8" })
      .export({ format: "der", type: "pkcs8" }),
    alg,
    true,
    ["sign"]
  );

  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + ttlMs);
  const clientKeys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);

  const clientCert = await x509.X509CertificateGenerator.create({
    serialNumber: createSerialNumber(),
    subject: `O=${orgId},OU=gateway-client,CN=${actorType}:${gatewayId}`,
    issuer: clientCaCert.subject,
    notAfter: getNotAfterWithClockSkew(expiresAt),
    notBefore: getNotBeforeWithClockSkew(issuedAt),
    signingKey: clientCaKey,
    publicKey: clientKeys.publicKey,
    signingAlgorithm: alg,
    extensions: [
      new x509.BasicConstraintsExtension(false),
      await x509.AuthorityKeyIdentifierExtension.create(clientCaCert, false),
      await x509.SubjectKeyIdentifierExtension.create(clientKeys.publicKey),
      new x509.CertificatePolicyExtension(["2.5.29.32.0"]), // anyPolicy
      new x509.KeyUsagesExtension(
        // eslint-disable-next-line no-bitwise
        x509.KeyUsageFlags[CertKeyUsage.DIGITAL_SIGNATURE] |
          x509.KeyUsageFlags[CertKeyUsage.KEY_ENCIPHERMENT] |
          x509.KeyUsageFlags[CertKeyUsage.KEY_AGREEMENT],
        true
      ),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage[CertExtendedKeyUsage.CLIENT_AUTH]], true),
      ...extensions
    ]
  });

  return {
    clientCertificate: clientCert.toString("pem"),
    clientPrivateKey: crypto.nativeCrypto.KeyObject.from(clientKeys.privateKey)
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    serverCertificateChain: constructPemChain([serverCaCert, rootCaCert])
  };
};

const jsonExtension = (oid: string, value: unknown) =>
  new x509.Extension(oid, false, Buffer.from(JSON.stringify(value)));

export class GatewayConnectionService implements TGatewayConnectionService {
  constructor(
    private readonly gatewayStore: TGatewayStore,
    private readonly orgGatewayCaService: TOrgGatewayCaService,
    private readonly relayCredentialIssuer: TRelayCredentialIssuer,
    private readonly tunnelClient: TGatewayTunnelClient,
    readonly agent: TGatewayAgent
  ) {}

  withProxy<T>(callback: (port: number) => Promise<T>, options: TGatewayProxyOptions): Promise<T> {
    return this.tunnelClient.withProxy(callback, options);
  }

  openProxy(options: TGatewayProxyOptions & { eager?: boolean }): Promise<TGatewayProxyServer> {
    return this.tunnelClient.openProxy(options);
  }

  async getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost,
    targetPort,
    // Named in the signed cert so the gateway need not trust a port out of the request body.
    additionalTargetPorts,
    transport
  }: TGetPlatformConnectionDetailsInput): Promise<TGatewayV2ConnectionDetails | undefined> {
    const gateway = await this.gatewayStore.findWithOrgName(gatewayId);
    if (!gateway) return undefined;

    const cas = await this.findCas(gateway.orgId);

    const { useDirect, useRelay, hasTransport } = GatewayTransports.restore(gateway).resolve(transport);
    if (!hasTransport) {
      throw new RuleViolationError({
        message: `Gateway does not have a ${transport ?? "reachable"} transport configured`
      });
    }

    const allowedPorts = [targetPort, ...(additionalTargetPorts ?? [])].filter(
      (port, index, ports) => port > 0 && ports.indexOf(port) === index
    );
    const routingInfo = {
      targetHost,
      targetPort,
      ...(allowedPorts.length > 1 ? { targetPorts: allowedPorts } : {})
    };

    const gatewayCredentials = await issueClientCertificate({
      cas: await cas.decryptForClientIssuance(),
      orgId: gateway.orgId,
      gatewayId,
      actorType: ActorType.PLATFORM,
      ttlMs: PLATFORM_CERT_TTL_MS,
      extensions: [
        jsonExtension(GATEWAY_ROUTING_INFO_OID, routingInfo),
        jsonExtension(GATEWAY_ACTOR_OID, { type: ActorType.PLATFORM })
      ]
    });

    const relayCredentials =
      useRelay && gateway.relayId ? await this.relayCredentials(gateway, gatewayId, undefined) : undefined;

    return {
      gatewayId,
      directAddress: useDirect ? (gateway.directAddress ?? undefined) : undefined,
      relayHost: relayCredentials?.relayHost,
      gateway: gatewayCredentials,
      relay: relayCredentials
        ? {
            clientCertificate: relayCredentials.clientCertificate,
            clientPrivateKey: relayCredentials.clientPrivateKey,
            serverCertificateChain: relayCredentials.serverCertificateChain
          }
        : undefined
    };
  }

  async getPAMConnectionDetails({
    gatewayId,
    sessionId,
    accountType,
    duration,
    host,
    port,
    actorMetadata,
    clientSupportsDirect
  }: TGetPamConnectionDetailsInput): Promise<TGatewayV2ConnectionDetails | undefined> {
    const gateway = await this.gatewayStore.findWithOrgName(gatewayId);
    if (!gateway) return undefined;

    const cas = await this.findCas(gateway.orgId);

    const { allowDirect, hasTransport, isDirectOnlyForOlderClient, gatewayHasTransport } =
      GatewayTransports.restore(gateway).resolveForClient(clientSupportsDirect);
    if (isDirectOnlyForOlderClient) {
      throw new RuleViolationError({
        message: "This gateway only supports direct connections. Upgrade the Infisical CLI to connect to it."
      });
    }
    if (!hasTransport) {
      throw new RuleViolationError({
        message: gatewayHasTransport
          ? "This gateway's connection transports are not supported by your client. Upgrade the Infisical CLI to connect to it."
          : "Gateway has no configured connection transport"
      });
    }

    const gatewayCredentials = await issueClientCertificate({
      cas: await cas.decryptForClientIssuance(),
      orgId: gateway.orgId,
      gatewayId,
      actorType: actorMetadata.type,
      ttlMs: duration ?? PLATFORM_CERT_TTL_MS,
      extensions: [
        jsonExtension(GATEWAY_ROUTING_INFO_OID, { targetHost: host, targetPort: port ?? 0 }),
        jsonExtension(GATEWAY_ACTOR_OID, { type: actorMetadata.type, id: actorMetadata.id, name: actorMetadata.name }),
        // "resourceType" is the name the current CLI reads.
        jsonExtension(PAM_INFO_OID, { sessionId, resourceType: accountType })
      ]
    });

    const relayCredentials = gateway.relayId ? await this.relayCredentials(gateway, gatewayId, duration) : undefined;

    return {
      gatewayId,
      directAddress: allowDirect ? (gateway.directAddress ?? undefined) : undefined,
      relayHost: relayCredentials?.relayHost,
      gateway: gatewayCredentials,
      relay: relayCredentials
        ? {
            clientCertificate: relayCredentials.clientCertificate,
            clientPrivateKey: relayCredentials.clientPrivateKey,
            serverCertificateChain: relayCredentials.serverCertificateChain
          }
        : undefined
    };
  }

  private async findCas(orgId: string) {
    const cas = await this.orgGatewayCaService.findOrgCas(orgId);
    if (!cas) throw new GatewayConfigNotFoundError(orgId);
    return cas;
  }

  private relayCredentials(gateway: TGatewayWithOrgName, gatewayId: string, duration: number | undefined) {
    return this.relayCredentialIssuer.getCredentialsForClient({
      relayId: gateway.relayId as string,
      orgId: gateway.orgId,
      orgName: gateway.orgName,
      gatewayId,
      gatewayName: gateway.name,
      duration
    });
  }
}
