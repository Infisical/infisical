export type OIDCConfigData = {
  id: string;
  issuer: string;
  authorizationEndpoint: string;
  configurationType: string;
  discoveryURL: string;
  jwksUri: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  isActive: boolean;
  orgId: string;
  clientId: string;
  clientSecret: string;
  allowedEmailDomains?: string;
  manageGroupMemberships: boolean;
  jwtSignatureAlgorithm: OIDCJWTSignatureAlgorithm;
  mfaClaimName: string;
  mfaAmrValues?: string[] | null;
  trustAssertedEmails: boolean;
  groupsClaimName: string;
  additionalScopes: string[] | null;
};

export enum OIDCJWTSignatureAlgorithm {
  RS256 = "RS256",
  HS256 = "HS256",
  RS512 = "RS512",
  EDDSA = "EdDSA"
}
