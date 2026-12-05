import { TOrgAuthMethodDirectory, TOrganizationsDependents } from "../dependencies";

const NEVER_REGISTERED =
  "Organizations' dependents were never registered. Call organizations.register in createDomains before organizations.start.";

// User Federation owns the SSO config tables and is built after this domain, so createDomains fills this in once
// (OrganizationsModule.register). Services hold the view below from construction and only read through it while a
// request runs, which is always after register.
export class OrganizationsDependents {
  private registered: TOrganizationsDependents | null = null;

  register(dependents: TOrganizationsDependents): void {
    if (this.registered) throw new Error("Organizations' dependents were already registered");
    this.registered = dependents;
  }

  assertRegistered(): void {
    this.require();
  }

  readonly orgAuthMethodDirectory: TOrgAuthMethodDirectory = {
    findOrgAuthMethods: async (orgIds) => this.require().orgAuthMethodDirectory.findOrgAuthMethods(orgIds)
  };

  private require(): TOrganizationsDependents {
    if (!this.registered) throw new Error(NEVER_REGISTERED);
    return this.registered;
  }
}
