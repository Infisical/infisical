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
  private constructor(
    readonly id: string,
    private name: string,
    private currentSlug: string,
    private readonly rootOrgId: string,
    readonly parentOrgId: string,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  // Slug defaults to one made from the name.
  static create(
    { name, slug, parent }: { name: string; slug?: string; parent: { id: string; rootOrgId: string } },
    now: Date = new Date()
  ): SubOrganization {
    return new SubOrganization(randomUUID(), name, slug ?? slugOf(name), parent.rootOrgId, parent.id, now, now);
  }

  static restore(record: TSubOrganizationRecord): SubOrganization {
    return new SubOrganization(
      record.id,
      record.name,
      record.slug,
      record.rootOrgId,
      record.parentOrgId,
      asDate(record.createdAt),
      asDate(record.updatedAt)
    );
  }

  get slug(): string {
    return this.currentSlug;
  }

  // A name alone also changes the slug (made from the name). Given together, each changes on its own. Returns
  // what to write, empty when nothing was asked.
  rename({ name, slug }: TSubOrganizationRename): TSubOrganizationRename {
    const changes: TSubOrganizationRename = {
      ...(name !== undefined && { name }),
      ...(slug !== undefined ? { slug } : name !== undefined && { slug: slugOf(name) })
    };
    if (changes.name !== undefined) this.name = changes.name;
    if (changes.slug !== undefined) this.currentSlug = changes.slug;
    return changes;
  }

  // A slug is unique among its parent's sub-orgs. `holder` is the sub-org of that parent holding this one's slug.
  assertSlugFree(holder: SubOrganization | null): void {
    if (holder && holder.id !== this.id) {
      throw new RuleViolationError({ message: `Sub-organization with slug "${this.currentSlug}" already exists` });
    }
  }

  toJSON(): TSubOrganizationRecord {
    return {
      id: this.id,
      name: this.name,
      slug: this.currentSlug,
      rootOrgId: this.rootOrgId,
      parentOrgId: this.parentOrgId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
