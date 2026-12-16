import { TSsoMethodDirectory, TUserFederationDependents } from "../dependencies";

const NEVER_REGISTERED =
  "User Federation's dependents were never registered. Call userFederation.register in createDomains before userFederation.start.";

// The EE module implements what CE services need from the SSO config tables, and it is built after them, so
// createDomains fills this in once (UserFederationModule.register). Services hold the view below from construction
// and only read through it while a request runs, which is always after register.
export class UserFederationDependents {
  private registered: TUserFederationDependents | null = null;

  register(dependents: TUserFederationDependents): void {
    if (this.registered) throw new Error("User Federation's dependents were already registered");
    this.registered = dependents;
  }

  assertRegistered(): void {
    this.require();
  }

  readonly ssoMethodDirectory: TSsoMethodDirectory = {
    listActiveMethods: async (orgId, options) => this.require().ssoMethodDirectory.listActiveMethods(orgId, options),
    findOrgAuthMethods: async (orgIds) => this.require().ssoMethodDirectory.findOrgAuthMethods(orgIds)
  };

  private require(): TUserFederationDependents {
    if (!this.registered) throw new Error(NEVER_REGISTERED);
    return this.registered;
  }
}
