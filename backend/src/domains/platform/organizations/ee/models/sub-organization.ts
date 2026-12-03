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

export type TNewSubOrganization = Pick<TSubOrganizationRecord, "name" | "slug" | "rootOrgId" | "parentOrgId">;

const slugOf = (name: string) => slugify(name, { lowercase: true });

// Slug is unique among its parent's sub-orgs.
export class SubOrganization {
  private constructor(private record: TSubOrganizationRecord) {}

  // Slug defaults to one made from the name.
  static plan({
    name,
    slug,
    rootOrgId,
    parentOrgId
  }: Omit<TNewSubOrganization, "slug"> & { slug?: string }): TNewSubOrganization {
    return { name, slug: slug ?? slugOf(name), rootOrgId, parentOrgId };
  }

  static slugTaken(slug: string): RuleViolationError {
    return new RuleViolationError({ message: `Sub-organization with slug "${slug}" already exists` });
  }

  static restore(record: TSubOrganizationRecord): SubOrganization {
    return new SubOrganization({ ...record, createdAt: asDate(record.createdAt), updatedAt: asDate(record.updatedAt) });
  }

  get id(): string {
    return this.record.id;
  }

  get parentOrgId(): string {
    return this.record.parentOrgId;
  }

  // A name alone also changes the slug (made from the name). Given together, each changes on its own.
  static renameChanges({ name, slug }: { name?: string; slug?: string }): { name?: string; slug?: string } {
    if (name !== undefined && slug === undefined) return { name, slug: slugOf(name) };
    return { ...(name !== undefined && { name }), ...(slug !== undefined && { slug }) };
  }

  toJSON(): TSubOrganizationRecord {
    return { ...this.record };
  }
}
