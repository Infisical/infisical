import { randomUUID } from "node:crypto";

import { TLdapGroupMaps } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";

export type TLdapGroupMapRecord = TLdapGroupMaps;

// CN equality in LDAP is case-insensitive (caseIgnoreMatch).
const sameCn = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Puts the members of an LDAP group, by CN, into an Infisical group of the org when they sign in through LDAP.
export class LdapGroupMap {
  private constructor(private readonly record: TLdapGroupMapRecord) {}

  // ldapGroupCN is the CN as the directory spells it; see matchCn.
  static create({ ldapConfigId, ldapGroupCN, groupId }: Omit<TLdapGroupMapRecord, "id">): LdapGroupMap {
    return new LdapGroupMap({ id: randomUUID(), ldapConfigId, ldapGroupCN, groupId });
  }

  static restore(record: TLdapGroupMapRecord): LdapGroupMap {
    return new LdapGroupMap({ ...record });
  }

  // The CN, of those the directory returned, that a CN an admin typed names. An exact match wins; otherwise a match in
  // another case only when there is one, since groups in different containers can have CNs differing only by case.
  // Null when none matches.
  static matchCn(requested: string, foundCns: string[]): string | null {
    const candidates = [...new Set(foundCns.filter((cn) => sameCn(cn, requested)))];
    if (candidates.includes(requested)) return requested;
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      throw new RuleViolationError({
        message: `Multiple LDAP groups match CN '${requested}' case-insensitively: ${candidates.join(", ")}. Enter the exact CN of the intended group.`
      });
    }
    return null;
  }

  // The Infisical groups the maps put a member of these LDAP groups in.
  static groupIdsFor(maps: LdapGroupMap[], memberOfCns: string[]): string[] {
    const cns = new Set(memberOfCns.map((cn) => cn.toLowerCase()));
    return maps.filter((map) => cns.has(map.ldapGroupCN.toLowerCase())).map((map) => map.groupId);
  }

  get id(): string {
    return this.record.id;
  }

  get ldapConfigId(): string {
    return this.record.ldapConfigId;
  }

  get ldapGroupCN(): string {
    return this.record.ldapGroupCN;
  }

  get groupId(): string {
    return this.record.groupId;
  }

  toJSON(): TLdapGroupMapRecord {
    return { ...this.record };
  }
}
