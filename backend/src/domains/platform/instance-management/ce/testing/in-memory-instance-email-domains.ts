import { randomUUID } from "node:crypto";

import { TEmailDomains } from "@app/db/schemas";
import { EntityNotFoundError } from "@app/domains/lib/errors";

import { TInstanceEmailDomainQuery, TInstanceEmailDomains } from "../services/dependencies";

// Stands in for Organizations' email domains: assigned domains are verified at once, as the real ones are.
export class InMemoryInstanceEmailDomains implements TInstanceEmailDomains {
  readonly rows = new Map<string, TEmailDomains>();

  readonly orgNames = new Map<string, string>();

  async listEmailDomainsAsInstanceAdmin({ offset, limit, searchTerm }: TInstanceEmailDomainQuery) {
    const matches = [...this.rows.values()]
      .map((row) => ({ ...row, orgName: this.orgNames.get(row.orgId) ?? null }))
      .filter((row) => !searchTerm || row.domain.includes(searchTerm));
    return { emailDomains: matches.slice(offset, offset + limit), total: matches.length };
  }

  async assignEmailDomainAsInstanceAdmin({ orgId, domain }: { orgId: string; domain: string }) {
    const now = new Date();
    const row: TEmailDomains = {
      id: randomUUID(),
      orgId,
      domain,
      status: "verified",
      verificationMethod: "admin",
      verificationCode: "code",
      verificationRecordName: `_infisical-verification.${domain}`,
      verifiedAt: now,
      codeExpiresAt: now,
      createdAt: now,
      updatedAt: now
    };
    this.rows.set(row.id, row);
    return row;
  }

  async deleteEmailDomainAsInstanceAdmin(emailDomainId: string) {
    const row = this.rows.get(emailDomainId);
    if (!row) throw new EntityNotFoundError({ message: `Email domain with ID '${emailDomainId}' not found` });
    this.rows.delete(emailDomainId);
    return row;
  }
}
