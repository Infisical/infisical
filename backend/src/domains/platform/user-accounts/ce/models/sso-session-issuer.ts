import { SsoPolicy } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";

export class SsoSessionIssuer {
  private constructor() {}

  static isSsoAuthMethod(authMethod: AuthMethod) {
    return SsoPolicy.isSamlMethod(authMethod) || authMethod === AuthMethod.OIDC || authMethod === AuthMethod.LDAP;
  }

  // The method alone is not enough: a SAML session another org's IdP minted would otherwise satisfy this org's
  // enforcement without its IdP, MFA or deprovisioning ever seeing the login. Tokens issued before the claim existed
  // carry no issuer and are taken at their method.
  static isIssuedByOrg({
    authMethod,
    issuingRootOrgId,
    rootOrgId
  }: {
    authMethod: AuthMethod;
    issuingRootOrgId?: string;
    rootOrgId: string;
  }) {
    return SsoSessionIssuer.isSsoAuthMethod(authMethod) && (!issuingRootOrgId || issuingRootOrgId === rootOrgId);
  }
}
