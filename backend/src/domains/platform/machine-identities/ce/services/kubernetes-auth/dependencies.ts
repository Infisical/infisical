import type https from "https";

import { TActorContext } from "@app/domains/lib/actor-context";
import type { TGatewayConnectedKubernetesAuth } from "@app/domains/platform/gateway/ce/module";
import type { TCreateTokenReviewResponse } from "@app/lib/credential-checks/kubernetes";

import { Identity } from "../../models/identity";
import { KubernetesAuth, KubernetesTokenReviewMode, TKubernetesAuthRecord } from "../../models/kubernetes-auth";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient, TTemplateLinkedConfigStore } from "../dependencies";

export type TKubernetesAuthStore = TAuthMethodStore<KubernetesAuth>;

// A Kubernetes template edit rewrites the whole connection, gateway columns included.
export type TKubernetesTemplatePatch = Required<
  Pick<
    TKubernetesAuthRecord,
    | "kubernetesHost"
    | "tokenReviewMode"
    | "allowedAudience"
    | "verifyTlsCertificate"
    | "encryptedKubernetesCaCertificate"
    | "encryptedKubernetesTokenReviewerJwt"
    | "isTokenReviewerJwtTemplateSourced"
    | "gatewayId"
    | "gatewayV2Id"
    | "gatewayPoolId"
  >
>;

export type TKubernetesTemplateLinkStore = TTemplateLinkedConfigStore<TKubernetesTemplatePatch>;

// The Kubernetes Auth configs that send through a gateway or a gateway pool, for the gateway's delete guard and its
// "connected resources" views. Replica reads.
export type TKubernetesGatewayUsageStore = {
  findByGatewayId(gatewayId: string): Promise<TGatewayConnectedKubernetesAuth[]>;
  // An entry for every id asked about, zero when nothing uses it.
  countByGatewayIds(gatewayIds: string[]): Promise<Map<string, number>>;
  findByGatewayPoolId(gatewayPoolId: string): Promise<TGatewayConnectedKubernetesAuth[]>;
  countByGatewayPoolIds(gatewayPoolIds: string[]): Promise<Map<string, number>>;
};

export type TKubernetesProbeResponse = { status: number; statusText: string; data: unknown };

// Sends one request to the API server for a probe, straight or over a gateway tunnel. Never refuses on a status.
export type TKubernetesProbeExecutor = (
  method: "get" | "post",
  path: string,
  body?: object,
  headers?: Record<string, string>
) => Promise<TKubernetesProbeResponse>;

export type TKubernetesClient = {
  // The https agent a TCP tunnel to the API server is opened with, trusting caCert.
  tunnelHttpsAgent(input: { caCert?: string; verifyTlsCertificate?: boolean; servername?: string }): https.Agent;
  // TokenReview with the reviewer JWT. Straight to the API server through the SSRF safe request client, or, through a
  // gateway, to the tunnel's local port (host and port). Refusals keep the legacy names and messages.
  reviewWithReviewerJwt(input: {
    identityId: string;
    host: string;
    port?: number;
    kubernetesHost: string;
    tokenReviewerJwt: string;
    serviceAccountJwt: string;
    allowedAudience: string;
    caCert?: string;
    verifyTlsCertificate: boolean;
    isThroughGateway: boolean;
  }): Promise<TCreateTokenReviewResponse>;
  // TokenReview by the gateway's own service account, over the tunnel's local port.
  reviewWithGatewayServiceAccount(input: {
    identityId: string;
    gatewayIdForLog: string | null;
    host: string;
    port: number;
    serviceAccountJwt: string;
    allowedAudience: string;
  }): Promise<TCreateTokenReviewResponse>;
  // A probe request over the tunnel's local port.
  sendThroughTunnel(input: {
    method: "get" | "post";
    url: string;
    body?: object;
    headers?: Record<string, string>;
    httpsAgent?: https.Agent;
  }): Promise<TKubernetesProbeResponse>;
  // GET /version, straight to kubernetesHost or through the executor. Fails only on an unreachable or 5xx server.
  validateHostConnectivity(input: {
    kubernetesHost?: string;
    caCert?: string;
    verifyTlsCertificate?: boolean;
    executor?: TKubernetesProbeExecutor;
  }): Promise<void>;
  // TokenReview of a fake token: fails when the reviewer may not review tokens.
  validateTokenReviewerPermissions(input: {
    kubernetesHost?: string;
    tokenReviewerJwt?: string;
    caCert?: string;
    verifyTlsCertificate?: boolean;
    executor?: TKubernetesProbeExecutor;
  }): Promise<void>;
};

export type TKubernetesAuthSettingsInput = {
  templateId?: string;
  // Absent when a template supplies them.
  kubernetesHost?: string | null;
  caCert?: string;
  verifyTlsCertificate?: boolean;
  tokenReviewerJwt?: string;
  tokenReviewMode?: KubernetesTokenReviewMode;
  allowedNamespaces: string;
  allowedNames: string;
  allowedAudience?: string;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TKubernetesAuthUpdateInput = Partial<
  Omit<TKubernetesAuthSettingsInput, "templateId" | "tokenReviewerJwt">
> & {
  // Undefined keeps the link, null unlinks the template, an ID links it.
  templateId?: string | null;
  // Undefined or empty keeps the stored JWT, null removes it.
  tokenReviewerJwt?: string | null;
};

// The config as the routes answer it. The reviewer JWT is write only: tokenReviewerJwt is always empty and
// hasTokenReviewerJwt says whether one is stored. gatewayId is the config's gatewayV2Id.
export type TKubernetesAuthWithOrg = TKubernetesAuthRecord & {
  orgId: string;
  caCert: string;
  tokenReviewerJwt: string;
  hasTokenReviewerJwt: boolean;
};

export type TKubernetesAuthService = {
  login(input: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }): Promise<TIssuedAccessToken & { identity: Identity; kubernetesAuth: TKubernetesAuthRecord }>;
  attach(
    input: TKubernetesAuthSettingsInput & { actor: TActorContext; identityId: string }
  ): Promise<TKubernetesAuthWithOrg>;
  update(
    input: TKubernetesAuthUpdateInput & { actor: TActorContext; identityId: string }
  ): Promise<TKubernetesAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TKubernetesAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TKubernetesAuthRecord & { orgId: string }>;
};
