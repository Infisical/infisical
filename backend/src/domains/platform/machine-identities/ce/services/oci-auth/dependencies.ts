import { TActorContext } from "@app/domains/lib/actor-context";

import { Identity } from "../../models/identity";
import { OciAuth, TOciAuthRecord, TOciCaller } from "../../models/oci-auth";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient } from "../dependencies";

export type TOciAuthStore = TAuthMethodStore<OciAuth>;

// The headers of a GetUser request the caller signed with its user API key.
export type TOciSignedHeaders = {
  authorization: string;
  host: string;
  "x-date"?: string;
  date?: string;
};

export type TOciIdentityClient = {
  // Replays the signed GetUser request to the host it names, which the caller has already checked is OCI Identity.
  // OCI and HTTP client errors pass through, as legacy let them.
  getUser(input: { identityId: string; userOcid: string; headers: TOciSignedHeaders }): Promise<TOciCaller>;
};

export type TOciAuthSettingsInput = {
  tenancyOcid: string;
  allowedUsernames: string | null;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TOciAuthWithOrg = TOciAuthRecord & { orgId: string };

type TOciAuthUpdateInput = Partial<Omit<TOciAuthSettingsInput, "tenancyOcid" | "allowedUsernames">> &
  Pick<TOciAuthSettingsInput, "tenancyOcid" | "allowedUsernames"> & { actor: TActorContext; identityId: string };

export type TOciAuthService = {
  login(input: {
    identityId: string;
    userOcid: string;
    headers: TOciSignedHeaders;
    organizationSlug?: string;
    client: TLoginClient;
  }): Promise<TIssuedAccessToken & { identity: Identity; ociAuth: TOciAuthRecord }>;
  attach(input: TOciAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TOciAuthWithOrg>;
  // tenancyOcid and allowedUsernames are always written; the policy fields left out keep their values.
  update(input: TOciAuthUpdateInput): Promise<TOciAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TOciAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TOciAuthWithOrg>;
};
