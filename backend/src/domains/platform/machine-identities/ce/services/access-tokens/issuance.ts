import { AccessToken } from "../../models/access-token";
import { AccessTokenClaims } from "../../models/access-token-claims";
import { TIssueAccessTokenInput } from "../dependencies";

// The token, its claims and the lifetime of its first JWT: the policy's TTLs capped at the ceiling. The claims keep the
// configured TTLs, so a renewal applies the caps again.
export const planAccessTokenIssuance = (
  input: TIssueAccessTokenInput,
  { name, ceilingSeconds, now = new Date() }: { name: string | null; ceilingSeconds: number; now?: Date }
): { token: AccessToken; claims: AccessTokenClaims; ttl: number } => {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const { requestedTTL, requestedMaxTTL } = input.policy.requestedTtls();
  const ttl = AccessTokenClaims.cappedTtl({
    requestedTTL,
    maxTTL: requestedMaxTTL,
    creationEpoch: nowSeconds,
    nowSeconds,
    ceilingSeconds
  });
  const token = AccessToken.issue(
    {
      identityId: input.identityId,
      authMethod: input.authMethod,
      subOrganizationId: input.subOrganizationId,
      accessTokenTTL: ttl,
      accessTokenMaxTTL: requestedMaxTTL,
      accessTokenNumUsesLimit: input.policy.accessTokenNumUsesLimit,
      accessTokenPeriod: input.policy.accessTokenPeriod,
      name,
      clientSecretId: input.clientSecretId
    },
    now
  );
  const claims = AccessTokenClaims.forIssue({
    token,
    policy: input.policy,
    identityName: input.identityName,
    orgId: input.orgId,
    rootOrgId: input.rootOrgId,
    parentOrgId: input.parentOrgId,
    identityAuth: input.identityAuth,
    cnf: input.cnf
  });
  return { token, claims, ttl };
};
