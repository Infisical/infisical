import { TIdpMfaSignal } from "@app/services/auth/idp-mfa-signal";

export const OIDC_CONFIG_AUDIT_FIELDS = [
  "configurationType",
  "discoveryURL",
  "issuer",
  "authorizationEndpoint",
  "jwksUri",
  "tokenEndpoint",
  "userinfoEndpoint",
  "allowedEmailDomains",
  "isActive",
  "manageGroupMemberships",
  "jwtSignatureAlgorithm",
  "mfaClaimName",
  "mfaAmrValues"
] as const;

export enum OIDCConfigurationType {
  CUSTOM = "custom",
  DISCOVERY_URL = "discoveryURL"
}

export enum OIDCJWTSignatureAlgorithm {
  RS256 = "RS256",
  HS256 = "HS256",
  RS512 = "RS512",
  EDDSA = "EdDSA"
}

export type TOidcLoginDTO = {
  externalId: string;
  email: string;
  firstName: string;
  lastName?: string;
  orgId: string;
  ip: string;
  userAgent: string;
  callbackPort?: string;
  groups?: string[];
  manageGroupMemberships?: boolean | null;
  idpMfa?: TIdpMfaSignal;
};

export type TGetOidcCfgDTO = {
  type: "internal";
  organizationId: string;
};
