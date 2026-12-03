import { StateConflictError } from "@app/domains/lib/errors";
import { SsoProvider } from "@app/lib/types";

import { LdapConfig } from "./ldap-config";
import { OidcConfig } from "./oidc-config";
import { SamlConfig } from "./saml-config";

export type TActiveSsoMethod = { method: SsoProvider; lastUsed: Date | null };

// The order a conflict is reported in, as before.
const METHOD_ORDER = [SsoProvider.Saml, SsoProvider.Oidc, SsoProvider.Ldap];

// Which of an org's SSO methods are active. An org signs in through one at a time; inactive configs of other methods
// are allowed, so a method can be prepared before it replaces the active one.
export class SsoMethodSelection {
  private constructor(private readonly active: TActiveSsoMethod[]) {}

  // Pass each method's config, or its active config; inactive ones are ignored either way.
  static fromConfigs({
    saml,
    oidc,
    ldap
  }: {
    saml: SamlConfig | null;
    oidc: OidcConfig | null;
    ldap: LdapConfig | null;
  }): SsoMethodSelection {
    const active: TActiveSsoMethod[] = [];
    if (saml?.isActive) active.push({ method: SsoProvider.Saml, lastUsed: saml.lastUsed });
    if (oidc?.isActive) active.push({ method: SsoProvider.Oidc, lastUsed: oidc.lastUsed });
    if (ldap?.isActive) active.push({ method: SsoProvider.Ldap, lastUsed: ldap.lastUsed });
    return new SsoMethodSelection(active);
  }

  // For OrgSsoSettings: enforcing SSO or enabling SCIM depends on what is active and whether it was signed in through.
  get activeMethods(): TActiveSsoMethod[] {
    return this.active.map((entry) => ({ ...entry }));
  }

  isActive(method: SsoProvider): boolean {
    return this.active.some((entry) => entry.method === method);
  }

  assertCanActivate(method: SsoProvider): void {
    const other = METHOD_ORDER.find((candidate) => candidate !== method && this.isActive(candidate));
    if (!other) return;
    const newName = method.toUpperCase();
    const activeName = other.toUpperCase();
    throw new StateConflictError({
      message: `Cannot activate ${newName} SSO because ${activeName} SSO is active for this organization. Deactivate ${activeName} SSO first.`
    });
  }
}
