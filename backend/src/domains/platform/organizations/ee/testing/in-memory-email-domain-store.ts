import { EmailDomain, EmailDomainStatus, TEmailDomainRecord } from "../models/email-domain";
import { TEmailDomainPageQuery, TEmailDomainStore } from "../services/dependencies";

export class InMemoryEmailDomainStore implements TEmailDomainStore {
  readonly rows = new Map<string, TEmailDomainRecord>();

  readonly authEnforcedOrgs = new Set<string>();

  readonly scimEnabledOrgs = new Set<string>();

  // The orgs `listOrgManagementFlags` knows about; a test adds the ones it uses.
  readonly orgs = new Set<string>();

  private all() {
    return [...this.rows.values()].map((row) => EmailDomain.restore(structuredClone(row)));
  }

  async listByOrg(orgId: string) {
    return this.all().filter((domain) => domain.orgId === orgId);
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }) {
    return this.all().find((domain) => domain.id === id && domain.orgId === orgId) ?? null;
  }

  async findById(id: string) {
    return this.all().find((domain) => domain.id === id) ?? null;
  }

  async listByDomain(domain: string) {
    return this.all().filter((row) => row.domain === domain);
  }

  // The org names `pageWithOrgNames` joins in; a test names the orgs it uses.
  readonly orgNames = new Map<string, string>();

  async pageWithOrgNames({ offset, limit, searchTerm }: TEmailDomainPageQuery) {
    const term = searchTerm?.toLowerCase();
    const matches = this.all()
      .map((emailDomain) => ({ emailDomain, orgName: this.orgNames.get(emailDomain.orgId) ?? null }))
      .filter(
        ({ emailDomain, orgName }) =>
          !term || emailDomain.domain.toLowerCase().includes(term) || orgName?.toLowerCase().includes(term)
      )
      .sort((a, b) =>
        a.emailDomain.domain < b.emailDomain.domain ? -1 : Number(a.emailDomain.domain > b.emailDomain.domain)
      );
    return { emailDomains: matches.slice(offset, offset + limit), total: matches.length };
  }

  async countVerifiedInOrg(orgId: string) {
    return this.all().filter((domain) => domain.orgId === orgId && domain.status === EmailDomainStatus.Verified).length;
  }

  private readonly rootOrgOf = new Map<string, string>();

  // An org never placed is its own root.
  placeOrg(orgId: string, rootOrgId: string): void {
    this.rootOrgOf.set(orgId, rootOrgId);
  }

  async countInOrgTree(rootOrgId: string) {
    return this.all().filter((domain) => (this.rootOrgOf.get(domain.orgId) ?? domain.orgId) === rootOrgId).length;
  }

  async isOrgAuthEnforced(orgId: string) {
    return this.authEnforcedOrgs.has(orgId);
  }

  async listOrgManagementFlags(orgIds: string[]) {
    return orgIds
      .filter((id) => this.orgs.has(id))
      .map((id) => ({
        id,
        scimEnabled: this.scimEnabledOrgs.has(id),
        authEnforced: this.authEnforcedOrgs.has(id)
      }));
  }

  async isDomainVerifiedByAny({ domain, orgIds }: { domain: string; orgIds: string[] }) {
    return this.all().some(
      (row) => row.domain === domain && row.status === EmailDomainStatus.Verified && orgIds.includes(row.orgId)
    );
  }

  async insert(domain: EmailDomain) {
    this.rows.set(domain.id, structuredClone(domain.toJSON()));
    return EmailDomain.restore(structuredClone(domain.toJSON()));
  }

  async save(domain: EmailDomain) {
    const { id, status, verifiedAt } = domain.toJSON();
    const row = this.rows.get(id);
    if (row) this.rows.set(id, { ...row, status, verifiedAt, updatedAt: new Date() });
    return EmailDomain.restore(structuredClone(this.rows.get(id) ?? domain.toJSON()));
  }

  async deleteById(id: string) {
    this.rows.delete(id);
  }
}
