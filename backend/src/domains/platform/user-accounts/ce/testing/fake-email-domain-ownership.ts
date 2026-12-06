import { TEmailDomainOwnership } from "../services/dependencies";

export class FakeEmailDomainOwnership implements TEmailDomainOwnership {
  // "orgId:domain"
  readonly owned = new Set<string>();

  own(orgId: string, domain: string): void {
    this.owned.add(`${orgId}:${domain}`);
  }

  async isEmailDomainOwnedBy({ email, orgId }: { email: string; orgId: string }): Promise<boolean> {
    const domain = email.split("@")[1]?.toLowerCase().trim();
    return Boolean(domain) && this.owned.has(`${orgId}:${domain}`);
  }
}
