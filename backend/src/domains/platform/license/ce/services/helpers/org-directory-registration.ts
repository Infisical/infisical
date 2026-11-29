import { TLicenseOrgDirectory } from "../dependencies";

// Organizations is built after License, so it registers its org facts here once from domains.ts
// (LicenseModule.registerOrgDirectory). Nothing reads them while domains are being built.
export class OrgDirectoryRegistration implements TLicenseOrgDirectory {
  private directory: TLicenseOrgDirectory | null = null;

  register(directory: TLicenseOrgDirectory): void {
    if (this.directory) throw new Error("License's org directory was already registered");
    this.directory = directory;
  }

  isRegistered() {
    return this.directory !== null;
  }

  findRootOrgId(orgId: string) {
    return this.registeredDirectory().findRootOrgId(orgId);
  }

  resolveRootOrgId(orgId: string) {
    return this.registeredDirectory().resolveRootOrgId(orgId);
  }

  countBillableOrgActors(orgId: string | null) {
    return this.registeredDirectory().countBillableOrgActors(orgId);
  }

  private registeredDirectory(): TLicenseOrgDirectory {
    if (!this.directory) {
      throw new Error("License's org directory was never registered. Call registerOrgDirectory in createDomains.");
    }
    return this.directory;
  }
}
