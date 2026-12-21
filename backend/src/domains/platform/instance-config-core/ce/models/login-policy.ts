import { RuleViolationError } from "@app/domains/lib/errors";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { DefaultAuthOrg, TDefaultAuthOrgRecord } from "./default-auth-org";

export enum LoginMethod {
  EMAIL = "email",
  GOOGLE = "google",
  GITHUB = "github",
  GITLAB = "gitlab",
  SAML = "saml",
  LDAP = "ldap",
  OIDC = "oidc"
}

const LOGIN_METHODS: readonly string[] = Object.values(LoginMethod);

// SAML and OIDC are missing on purpose: those logins are not stored in a user's auth methods, only as an alias.
const OWN_AUTH_METHOD: Partial<Record<LoginMethod, AuthMethod>> = {
  [LoginMethod.EMAIL]: AuthMethod.EMAIL,
  [LoginMethod.GOOGLE]: AuthMethod.GOOGLE,
  [LoginMethod.GITLAB]: AuthMethod.GITLAB,
  [LoginMethod.GITHUB]: AuthMethod.GITHUB,
  [LoginMethod.LDAP]: AuthMethod.LDAP
};

// What one account can sign in with.
export type TSignInMethods = {
  authMethods: readonly string[];
  hasSamlAlias: boolean;
  hasOidcAlias: boolean;
};

// Field names match the super_admin row, so restore() takes the row as it is.
export type TLoginPolicyRecord = TDefaultAuthOrgRecord & {
  enabledLoginMethods?: string[] | null;
  trustLdapEmails?: boolean | null;
};

// How users log in: the methods enabled instance-wide (null is all of them), whether LDAP logins skip email
// verification, and the default auth org.
export class LoginPolicy {
  private constructor(
    private readonly enabledLoginMethods: readonly string[] | null,
    private readonly trustLdapEmails: boolean | null,
    private readonly defaultAuthOrg: DefaultAuthOrg
  ) {}

  // Refuses a set of login methods that would leave the admin changing them unable to sign in again.
  static assertKeepsAccess(methods: readonly LoginMethod[], signIn: TSignInMethods): void {
    const keepsAccess = methods.some((method) => {
      if (method === LoginMethod.SAML) return signIn.hasSamlAlias;
      if (method === LoginMethod.OIDC) return signIn.hasOidcAlias;
      const authMethod = OWN_AUTH_METHOD[method];
      return authMethod !== undefined && signIn.authMethods.includes(authMethod);
    });
    if (!keepsAccess) {
      throw new RuleViolationError({
        name: "SUPER_ADMIN_AUTH_METHOD_LOCKOUT",
        message: "You must configure at least one auth method to prevent account lockout"
      });
    }
  }

  static restore(record: TLoginPolicyRecord): LoginPolicy {
    return new LoginPolicy(
      record.enabledLoginMethods ?? null,
      record.trustLdapEmails ?? null,
      DefaultAuthOrg.restore(record)
    );
  }

  // The org whose SSO the login page offers, if the instance names one.
  get defaultAuthOrgId(): string | null {
    return this.defaultAuthOrg.id;
  }

  // No list stored means every method is enabled.
  allows(method: LoginMethod): boolean {
    return !this.enabledLoginMethods || this.enabledLoginMethods.includes(method);
  }

  // Whether an LDAP login skips email verification because the instance admin trusts the directory's emails.
  trustsLdapEmails(): boolean {
    return Boolean(this.trustLdapEmails);
  }

  changeLoginMethods(methods: LoginMethod[]): LoginPolicy {
    if (methods.length === 0) {
      throw new RuleViolationError({ message: "At least one login method should be enabled." });
    }
    const unknown = methods.filter((method) => !LOGIN_METHODS.includes(method));
    if (unknown.length > 0) {
      throw new RuleViolationError({ message: `Unknown login method: ${unknown.join(", ")}` });
    }
    return new LoginPolicy([...methods], this.trustLdapEmails, this.defaultAuthOrg);
  }

  changeTrustLdapEmails(trust: boolean): LoginPolicy {
    return new LoginPolicy(this.enabledLoginMethods, trust, this.defaultAuthOrg);
  }

  changeDefaultAuthOrg(orgId: string | null): LoginPolicy {
    return new LoginPolicy(this.enabledLoginMethods, this.trustLdapEmails, this.defaultAuthOrg.select(orgId));
  }

  toJSON(): Required<TLoginPolicyRecord> {
    return {
      enabledLoginMethods: this.enabledLoginMethods ? [...this.enabledLoginMethods] : null,
      trustLdapEmails: this.trustLdapEmails,
      ...this.defaultAuthOrg.toJSON()
    };
  }
}
