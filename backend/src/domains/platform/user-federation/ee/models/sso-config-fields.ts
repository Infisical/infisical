// The SSO configs' enumerated values and the fields their audit logs record. No imports, because a migration and the
// SAML seed read the enums too.

export enum SamlProviders {
  OKTA_SAML = "okta-saml",
  AZURE_SAML = "azure-saml",
  JUMPCLOUD_SAML = "jumpcloud-saml",
  GOOGLE_SAML = "google-saml",
  KEYCLOAK_SAML = "keycloak-saml",
  AUTH0_SAML = "auth0-saml"
}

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

// Non-secret config fields recorded on create and update audit events.
export const SAML_CONFIG_AUDIT_FIELDS = [
  "authProvider",
  "isActive",
  "entryPoint",
  "issuer",
  "enableGroupSync",
  "mfaSignalAttribute",
  "mfaAuthnContexts",
  "mfaAttributeValues"
] as const;

export type TSamlConfigAuditFields = {
  authProvider: SamlProviders;
  isActive: boolean;
  entryPoint: string;
  issuer: string;
  enableGroupSync?: boolean;
  mfaSignalAttribute?: string | null;
  mfaAuthnContexts?: string[] | null;
  mfaAttributeValues?: string[] | null;
};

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
  "mfaAmrValues",
  "trustAssertedEmails",
  "groupsClaimName",
  "additionalScopes"
] as const;

export const LDAP_CONFIG_AUDIT_FIELDS = [
  "isActive",
  "url",
  "bindDN",
  "searchBase",
  "searchFilter",
  "uniqueUserAttribute",
  "groupSearchBase",
  "groupSearchFilter"
] as const;

export type TLdapConfigAuditFields = {
  isActive: boolean;
  url: string;
  bindDN: string;
  searchBase: string;
  searchFilter: string;
  uniqueUserAttribute: string;
  groupSearchBase: string;
  groupSearchFilter: string;
};
