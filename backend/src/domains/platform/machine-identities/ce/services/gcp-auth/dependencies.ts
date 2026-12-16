import { TActorContext } from "@app/domains/lib/actor-context";

import { GcpAuth, TGcpAuthRecord, TGcpCaller } from "../../models/gcp-auth";
import { Identity } from "../../models/identity";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient } from "../dependencies";

export type TGcpAuthStore = TAuthMethodStore<GcpAuth>;

export type TGcpIdentityClient = {
  // Verifies the token for the config's type with the identity as audience. A refused token is the shared
  // validator's UnauthorizedError, passed through as legacy did.
  verifyToken(input: { type: string; audience: string; jwt: string }): Promise<TGcpCaller>;
};

export type TGcpAuthSettingsInput = {
  type: "iam" | "gce";
  allowedServiceAccounts: string;
  allowedProjects: string;
  allowedZones: string;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TGcpAuthWithOrg = TGcpAuthRecord & { orgId: string };

export type TGcpAuthService = {
  login(input: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }): Promise<TIssuedAccessToken & { identity: Identity; gcpAuth: TGcpAuthRecord }>;
  attach(input: TGcpAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TGcpAuthWithOrg>;
  update(
    input: Partial<TGcpAuthSettingsInput> & { actor: TActorContext; identityId: string }
  ): Promise<TGcpAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TGcpAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TGcpAuthWithOrg>;
};
