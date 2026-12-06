import { randomUUID } from "node:crypto";

import slugify from "@sindresorhus/slugify";

import { RuleViolationError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";

export type TSubOrganizationRecord = {
  id: string;
  name: string;
  slug: string;
  rootOrgId: string;
  parentOrgId: string;
  createdAt: Date;
  updatedAt: Date;
};

export type TSubOrganizationRename = { name?: string; slug?: string };

const slugOf = (name: string) => slugify(name, { lowercase: true });

export class SubOrganization {
  private constructor(private record: TSubOrganizationRecord) {}

  // Slug defaults to one made from the name.
  static create(
    { name, slug, parent }: { name: string; slug?: string; parent: { id: string; rootOrgId: string } },
    now: Date = new Date()
  ): SubOrganization {
    return new SubOrganization({
      id: randomUUID(),
      name,
      slug: slug ?? slugOf(name),
      rootOrgId: parent.rootOrgId,
      parentOrgId: parent.id,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TSubOrganizationRecord): SubOrganization {
    return new SubOrganization({ ...record, createdAt: asDate(record.createdAt), updatedAt: asDate(record.updatedAt) });
  }

  get id(): string {
    return this.record.id;
  }

  get slug(): string {
    return this.record.slug;
  }

  get parentOrgId(): string {
    return this.record.parentOrgId;
  }

  // A name alone also changes the slug (made from the name). Given together, each changes on its own. Returns
  // what to write, empty when nothing was asked.
  rename({ name, slug }: TSubOrganizationRename): TSubOrganizationRename {
    const changes: TSubOrganizationRename = {
      ...(name !== undefined && { name }),
      ...(slug !== undefined ? { slug } : name !== undefined && { slug: slugOf(name) })
    };
    this.record = { ...this.record, ...changes };
    return changes;
  }

  // A slug is unique among its parent's sub-orgs. `holder` is the sub-org of that parent holding this one's slug.
  assertSlugFree(holder: SubOrganization | null): void {
    if (holder && holder.id !== this.record.id) {
      throw new RuleViolationError({ message: `Sub-organization with slug "${this.record.slug}" already exists` });
    }
  }

  toJSON(): TSubOrganizationRecord {
    return { ...this.record };
  }
}
