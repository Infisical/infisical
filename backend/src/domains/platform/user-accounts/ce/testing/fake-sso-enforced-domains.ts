import { TSsoEnforcedDomains } from "../services/dependencies";

export class FakeSsoEnforcedDomains implements TSsoEnforcedDomains {
  private readonly enforced = new Set<string>();

  enforce(domain: string): void {
    this.enforced.add(domain);
  }

  async isDomainSsoEnforced(domain: string): Promise<boolean> {
    return this.enforced.has(domain.toLowerCase().trim());
  }
}
