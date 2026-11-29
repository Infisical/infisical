import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { TRoles } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { unpackPermissions } from "@app/lib/casl/permission-schemas";
import { asDate } from "@app/lib/fn/dates";
import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";

import { Grant } from "./grant";

export type TRoleRecord = TRoles;

// Who a custom role belongs to.
export type TRoleOwnerRef = { orgId: string } | { projectId: string };

export type TNewRole = {
  owner: TRoleOwnerRef;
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

// Rules may template only the identity's own attributes ({{identity.*}}), escaped, so a role can't render anything
// else into a condition. Checked on the JSON-encoded packed rules, encoded once more, as they have always been.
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

  // A role whose rules were checked when first stored (a project template's), copied to a new owner as stored.
  static copyStored(
    { owner, name, slug, permissions }: { owner: TRoleOwnerRef; name: string; slug: string; permissions: unknown[] },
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

  // The rules unpacked, as the API returns them.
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
