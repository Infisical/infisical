import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { TRoles } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { unpackPermissions } from "@app/lib/casl/permission-schemas";
import { asDate } from "@app/lib/fn/dates";
import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";

import { Grant } from "./grant";

export type TRoleRecord = TRoles;

export type TRoleOwner = { orgId: string } | { projectId: string };

export type TNewRole = {
  owner: TRoleOwner;
  name: string;
  slug: string;
  description?: string | null;
  // Unpacked CASL rules; held and stored packed.
  rules: unknown[];
};

export type TRoleChanges = Partial<{
  name: string;
  slug: string;
  description: string | null;
  rules: unknown[];
}>;

const packed = (rules: unknown[]) => packRules(rules as Parameters<typeof packRules>[0]);

// Rules may template only {{identity.*}}, escaped. The double JSON encoding is on purpose: stored roles were checked
// that way.
const assertSafeTemplates = (templateName: string, packedRules: unknown[] | undefined) => {
  const template = JSON.stringify(packedRules ? JSON.stringify(packedRules) : []);
  const isSafe = isValidHandleBarTemplate(template, {
    allowedExpressions: (val) => val.includes("identity."),
    allowedHelpers: ["stripPrefix", "trimSuffix"],
    rejectUnescaped: true
  });
  if (!isSafe) throw new RuleViolationError({ message: `Template sanitization failed: ${templateName}` });
};

// Custom roles only. Built-in roles aren't stored; their scope owners define them in code.
export class Role {
  private constructor(private record: TRoleRecord) {}

  static create({ owner, name, slug, description = null, rules }: TNewRole, now: Date = new Date()): Role {
    const permissions = packed(rules);
    assertSafeTemplates("Role Creation", permissions);
    return new Role({
      id: randomUUID(),
      name,
      slug,
      description,
      permissions,
      orgId: "orgId" in owner ? owner.orgId : null,
      projectId: "projectId" in owner ? owner.projectId : null,
      createdAt: now,
      updatedAt: now
    });
  }

  // Copies an already-checked role (a project template's) to a new owner, skipping the template check.
  static copyStored(
    { owner, name, slug, permissions }: { owner: TRoleOwner; name: string; slug: string; permissions: unknown[] },
    now: Date = new Date()
  ): Role {
    return new Role({
      id: randomUUID(),
      name,
      slug,
      description: null,
      permissions,
      orgId: "orgId" in owner ? owner.orgId : null,
      projectId: "projectId" in owner ? owner.projectId : null,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TRoleRecord): Role {
    return new Role({ ...record, createdAt: asDate(record.createdAt), updatedAt: asDate(record.updatedAt) });
  }

  get id(): string {
    return this.record.id;
  }

  get slug(): string {
    return this.record.slug;
  }

  get name(): string {
    return this.record.name;
  }

  get projectId(): string | null {
    return this.record.projectId ?? null;
  }

  // Fields left out stay as they are.
  change({ name, slug, description, rules }: TRoleChanges): void {
    const permissions = rules ? packed(rules) : undefined;
    assertSafeTemplates("Role Update", permissions);
    this.record = {
      ...this.record,
      ...(name !== undefined && { name }),
      ...(slug !== undefined && { slug }),
      ...(description !== undefined && { description }),
      ...(permissions !== undefined && { permissions })
    };
  }

  unpackedRules() {
    return unpackPermissions(this.record.permissions);
  }

  toGrant(): Grant {
    return Grant.custom(this.record.permissions);
  }

  toJSON(): TRoleRecord {
    return { ...this.record };
  }
}
