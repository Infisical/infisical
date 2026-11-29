import crypto from "node:crypto";

import slugify from "@sindresorhus/slugify";

import { alphaNumericNanoId } from "@app/lib/nanoid";

export type TNewOrganizationRecord = {
  id: string;
  name: string;
  slug: string;
  createdByUserId: string | null;
  // An org created here writes the org-scoped secret value digest on every secret from the start, so it needs no
  // backfill. The column defaults to false so an org an older replica creates mid-deploy is not marked complete.
  orgWideSecretValueTrackingEnabled: true;
  createdAt: Date;
  updatedAt: Date;
};

// A root org about to be inserted. The slug gets a random suffix so two orgs can share a name.
export class NewOrganization {
  private constructor(private readonly record: TNewOrganizationRecord) {}

  static create(
    { name, createdByUserId = null }: { name: string; createdByUserId?: string | null },
    now: Date = new Date()
  ): NewOrganization {
    return new NewOrganization({
      id: crypto.randomUUID(),
      name,
      slug: slugify(`${name}-${alphaNumericNanoId(4)}`),
      createdByUserId,
      orgWideSecretValueTrackingEnabled: true,
      createdAt: now,
      updatedAt: now
    });
  }

  get id(): string {
    return this.record.id;
  }

  get createdByUserId(): string | null {
    return this.record.createdByUserId;
  }

  toJSON(): TNewOrganizationRecord {
    return { ...this.record };
  }
}
