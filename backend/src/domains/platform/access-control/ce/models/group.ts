import { randomUUID } from "node:crypto";

import slugify from "@sindresorhus/slugify";

import { alphaNumericNanoId } from "@app/lib/nanoid";

export type TGroupRecord = {
  id: string;
  orgId: string;
  name: string;
  slug: string;
  createdAt: Date;
  updatedAt: Date;
};

export type TNewGroup = { orgId: string; name: string; slug?: string };

// The org's own group and the root of its tree, which the org-access locks are keyed on.
export type TGroupRef = { id: string; orgId: string; rootOrgId: string };

// A set of users and identities that holds memberships as one actor. It belongs to the org that created it; a sub-org
// can link a root org's group, which gives it a membership there without changing who owns it.
export class Group {
  private constructor(
    readonly id: string,
    readonly orgId: string,
    private groupName: string,
    private groupSlug: string,
    readonly createdAt: Date,
    readonly updatedAt: Date
  ) {}

  // Without a slug, one is derived from the name with a random suffix, so two groups can share a name's slug stem.
  static create({ orgId, name, slug }: TNewGroup): Group {
    const now = new Date();
    return new Group(randomUUID(), orgId, name, slug || slugify(`${name}-${alphaNumericNanoId(4)}`), now, now);
  }

  static restore({ id, orgId, name, slug, createdAt, updatedAt }: TGroupRecord): Group {
    return new Group(id, orgId, name, slug, createdAt, updatedAt);
  }

  get name(): string {
    return this.groupName;
  }

  get slug(): string {
    return this.groupSlug;
  }

  // False for a root org's group seen from a sub-org it is linked into.
  isOwnedBy(orgId: string): boolean {
    return this.orgId === orgId;
  }

  rename({ name, slug }: { name?: string; slug?: string }): void {
    if (name !== undefined) this.groupName = name;
    if (slug) this.groupSlug = slugify(slug);
  }

  refIn(rootOrgId: string): TGroupRef {
    return { id: this.id, orgId: this.orgId, rootOrgId };
  }

  toJSON(): TGroupRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      name: this.groupName,
      slug: this.groupSlug,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
