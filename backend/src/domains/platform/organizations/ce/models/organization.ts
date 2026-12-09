import crypto from "node:crypto";

import slugify from "@sindresorhus/slugify";

import { alphaNumericNanoId } from "@app/lib/nanoid";

export type TOrganizationRecord = {
  id: string;
  name: string;
  slug: string;
  createdByUserId: string | null;
  // New orgs write the org-scoped secret value digest from day one, so no backfill. The column defaults to false so an
  // org an older replica creates mid-deploy isn't marked complete.
  orgWideSecretValueTrackingEnabled: boolean;
};

// A new root org, about to be inserted. The rules for the org a request acts at are on OrgLevel; reads for the API
// return the store's rows, which carry columns other domains own.
export class Organization {
  private constructor(private readonly record: TOrganizationRecord) {}

  // The random slug suffix lets two orgs share a name.
  static create({ name, createdByUserId = null }: { name: string; createdByUserId?: string | null }): Organization {
    return new Organization({
      id: crypto.randomUUID(),
      name,
      slug: slugify(`${name}-${alphaNumericNanoId(4)}`),
      createdByUserId,
      orgWideSecretValueTrackingEnabled: true
    });
  }

  toJSON(): TOrganizationRecord {
    return { ...this.record };
  }
}
