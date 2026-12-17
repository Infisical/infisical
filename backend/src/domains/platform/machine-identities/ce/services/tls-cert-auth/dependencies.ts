import { TActorContext } from "@app/domains/lib/actor-context";

import { Identity } from "../../models/identity";
import { TlsCertAuth, TTlsCertAuthRecord } from "../../models/tls-cert-auth";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient } from "../dependencies";

export type TTlsCertAuthStore = TAuthMethodStore<TlsCertAuth>;

export type TTlsCertAuthSettingsInput = {
  caCertificate: string;
  allowedCommonNames?: string | null;
  allowedSubjectAltNames?: string[] | null;
  verifyClientCertificateChain?: boolean;
  bindAccessTokenToCertificate?: boolean;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TTlsCertAuthWithOrg = TTlsCertAuthRecord & { orgId: string };

export type TTlsCertAuthService = {
  // clientCertificate is the header value as the proxy forwards it: the URL-encoded PEM chain, leaf first.
  login(input: {
    identityId: string;
    clientCertificate: string;
    organizationSlug?: string;
    client: TLoginClient;
  }): Promise<TIssuedAccessToken & { identity: Identity; tlsCertAuth: TTlsCertAuthRecord }>;
  attach(input: TTlsCertAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TTlsCertAuthWithOrg>;
  update(
    input: Partial<TTlsCertAuthSettingsInput> & { actor: TActorContext; identityId: string }
  ): Promise<TTlsCertAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TTlsCertAuthWithOrg & { caCertificate: string }>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TTlsCertAuthWithOrg>;
};
