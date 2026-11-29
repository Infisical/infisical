import crypto from "node:crypto";

import slugify from "@sindresorhus/slugify";

import { ProjectType, ProjectVersion } from "@app/db/schemas";
import { alphaNumericNanoId } from "@app/lib/nanoid";

export type TNewProjectRecord = {
  id: string;
  name: string;
  description: string | null;
  orgId: string;
  slug: string;
  type: ProjectType;
  kmsSecretManagerKeyId: string | null;
  version: ProjectVersion.V3;
  pitVersionLimit: number;
  hasDeleteProtection: boolean | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TNewProjectInput = {
  orgId: string;
  name: string;
  description?: string | null;
  // A chosen slug is kept as given; without one the name gets a random suffix, so two projects can share a name.
  slug?: string | null;
  type: ProjectType;
  kmsSecretManagerKeyId?: string | null;
  hasDeleteProtection?: boolean | null;
};

// A project about to be inserted.
export class NewProject {
  private constructor(
    private readonly record: TNewProjectRecord,
    readonly hasChosenSlug: boolean
  ) {}

  static create(
    {
      orgId,
      name,
      description = null,
      slug,
      type,
      kmsSecretManagerKeyId = null,
      hasDeleteProtection = null
    }: TNewProjectInput,
    now: Date = new Date()
  ): NewProject {
    return new NewProject(
      {
        id: crypto.randomUUID(),
        name,
        description,
        orgId,
        slug: slug || slugify(`${name}-${alphaNumericNanoId(4)}`),
        type,
        kmsSecretManagerKeyId,
        version: ProjectVersion.V3,
        pitVersionLimit: 10,
        hasDeleteProtection,
        createdAt: now,
        updatedAt: now
      },
      Boolean(slug)
    );
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get slug(): string {
    return this.record.slug;
  }

  toJSON(): TNewProjectRecord {
    return { ...this.record };
  }
}
