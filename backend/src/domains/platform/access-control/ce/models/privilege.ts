import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { TAdditionalPrivileges, TemporaryPermissionMode } from "@app/db/schemas";
import { Actor, TPrivilegeHolderKind } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { unpackPermissions } from "@app/lib/casl/permission-schemas";
import { asDate } from "@app/lib/fn/dates";
import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";

import { Grant } from "./grant";
import { TemporaryAccess } from "./temporary-access";

export type TPrivilegeRecord = TAdditionalPrivileges;

// Time-bound access lasts the range ("1h", "7d") from the start time. Relative is the only mode.
export type TPrivilegeTemporaryInput = {
  isTemporary: boolean;
  temporaryRange?: string | null;
  temporaryAccessStartTime?: string | Date | null;
};

export const PRIVILEGE_ACTOR_COLUMNS: Readonly<Record<TPrivilegeHolderKind, "actorUserId" | "actorIdentityId">> = {
  [ActorType.USER]: "actorUserId",
  [ActorType.IDENTITY]: "actorIdentityId"
};

export type TNewPrivilege = TPrivilegeTemporaryInput & {
  projectId: string;
  actor: Actor<TPrivilegeHolderKind>;
  name: string;
  // Unpacked CASL rules; held and stored packed.
  rules: unknown;
};

// Privilege from an approval grant. Rules are stored as the request holds them (already packed) and the window is
// the grant's own.
export type TNewGrantPrivilege = {
  projectId: string;
  userId: string;
  grantId: string;
  name: string;
  packedRules: unknown;
  window: { range: string; startsAt: Date; endsAt: Date } | null;
};

export type TPrivilegeChanges = Partial<TPrivilegeTemporaryInput> & {
  name?: string;
  rules?: unknown;
};

const packed = (rules: unknown) => packRules((rules ?? []) as Parameters<typeof packRules>[0]);

// Rules may template only {{identity.*}}, escaped. A change without rules checks an empty list.
const assertSafeTemplates = (rules: unknown) => {
  const isSafe = isValidHandleBarTemplate(JSON.stringify(rules || []), {
    allowedExpressions: (val) => val.includes("identity."),
    allowedHelpers: ["stripPrefix", "trimSuffix"],
    rejectUnescaped: true
  });
  if (!isSafe) throw new RuleViolationError({ message: "Template sanitization failed: Additional Privilege Create" });
};

const temporaryColumns = (temporaryRange?: string | null, temporaryAccessStartTime?: string | Date | null) => {
  const { range, startsAt, endsAt } = TemporaryAccess.window(
    { temporaryRange, temporaryAccessStartTime },
    "Temporary mode expects start time and range"
  );
  return {
    temporaryMode: TemporaryPermissionMode.Relative,
    temporaryRange: range,
    temporaryAccessStartTime: startsAt,
    temporaryAccessEndTime: endsAt
  };
};

const definedOnly = <T extends object>(changes: T): Partial<T> =>
  Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) as Partial<T>;

// Extra permissions on top of roles, org- or project-wide. A folder grant is a privilege on one secret folder that
// holds a folder role instead of rules.
export class Privilege {
  private constructor(
    private readonly record: TPrivilegeRecord,
    private readonly access: TemporaryAccess
  ) {}

  static create(
    { projectId, actor, name, rules, isTemporary, temporaryRange, temporaryAccessStartTime }: TNewPrivilege,
    now: Date = new Date()
  ): Privilege {
    assertSafeTemplates(rules);
    const record: TPrivilegeRecord = {
      id: randomUUID(),
      name,
      isTemporary,
      temporaryMode: null,
      temporaryRange: null,
      temporaryAccessStartTime: null,
      temporaryAccessEndTime: null,
      permissions: packed(rules),
      actorUserId: null,
      actorIdentityId: null,
      [PRIVILEGE_ACTOR_COLUMNS[actor.type]]: actor.id,
      orgId: null,
      projectId,
      folderId: null,
      role: null,
      grantId: null,
      appliesToSubfolders: null,
      createdAt: now,
      updatedAt: now,
      ...(isTemporary ? temporaryColumns(temporaryRange, temporaryAccessStartTime) : {})
    };
    return new Privilege(record, TemporaryAccess.restore(record));
  }

  static issueForGrant(
    { projectId, userId, grantId, name, packedRules, window }: TNewGrantPrivilege,
    now: Date = new Date()
  ): Privilege {
    const record: TPrivilegeRecord = {
      id: randomUUID(),
      name,
      isTemporary: Boolean(window),
      temporaryMode: window ? TemporaryPermissionMode.Relative : null,
      temporaryRange: window?.range ?? null,
      temporaryAccessStartTime: window?.startsAt ?? null,
      temporaryAccessEndTime: window?.endsAt ?? null,
      permissions: packedRules,
      actorUserId: userId,
      actorIdentityId: null,
      orgId: null,
      projectId,
      folderId: null,
      role: null,
      grantId,
      appliesToSubfolders: null,
      createdAt: now,
      updatedAt: now
    };
    return new Privilege(record, TemporaryAccess.restore(record));
  }

  // No validation. Dates can come back as strings from the cache.
  static restore(record: TPrivilegeRecord): Privilege {
    const restored: TPrivilegeRecord = {
      ...record,
      isTemporary: Boolean(record.isTemporary),
      temporaryAccessStartTime: asDate(record.temporaryAccessStartTime),
      temporaryAccessEndTime: asDate(record.temporaryAccessEndTime),
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    };
    return new Privilege(restored, TemporaryAccess.restore(restored));
  }

  get id(): string {
    return this.record.id;
  }

  get name(): string {
    return this.record.name;
  }

  get isTemporary(): boolean {
    return Boolean(this.record.isTemporary);
  }

  get temporaryAccessStartTime(): Date | null {
    return this.record.temporaryAccessStartTime ?? null;
  }

  get temporaryAccessEndTime(): Date | null {
    return this.record.temporaryAccessEndTime ?? null;
  }

  get projectId(): string | null {
    return this.record.projectId ?? null;
  }

  // The approval grant this privilege came from, if any.
  get grantId(): string | null {
    return this.record.grantId ?? null;
  }

  get actor(): Actor<TPrivilegeHolderKind> | null {
    if (this.record.actorUserId) return Actor.user(this.record.actorUserId);
    if (this.record.actorIdentityId) return Actor.identity(this.record.actorIdentityId);
    return null;
  }

  // folderId and folderRole are null for anything but a folder grant.
  get folderId(): string | null {
    return this.record.folderId ?? null;
  }

  get folderRole(): string | null {
    return this.record.folderId ? (this.record.role ?? null) : null;
  }

  get appliesToSubfolders(): boolean {
    return Boolean(this.record.folderId && this.record.appliesToSubfolders);
  }

  unpackedRules() {
    return unpackPermissions(this.record.permissions);
  }

  // A temporary result gets its end time recomputed. Going permanent leaves the old temporary columns as they were.
  change(input: TPrivilegeChanges): Privilege {
    const changes = definedOnly(input);
    assertSafeTemplates(changes.rules);
    const name = changes.name ?? this.record.name;
    const permissions = changes.rules ? packed(changes.rules) : this.record.permissions;
    const isTemporary = changes.isTemporary ?? Boolean(this.record.isTemporary);
    const next: TPrivilegeRecord = isTemporary
      ? {
          ...this.record,
          name,
          isTemporary: true,
          permissions,
          ...temporaryColumns(
            changes.temporaryRange ?? this.record.temporaryRange,
            changes.temporaryAccessStartTime ?? this.record.temporaryAccessStartTime
          )
        }
      : { ...this.record, name, isTemporary: false, permissions };
    return new Privilege(next, TemporaryAccess.restore(next));
  }

  isActive(now: Date = new Date()): boolean {
    return this.access.isActive(now);
  }

  // Matches the privilege store's count, which leaves these out.
  hasExpired(now: Date = new Date()): boolean {
    const endsAt = this.temporaryAccessEndTime;
    return this.isTemporary && endsAt !== null && endsAt <= now;
  }

  toGrant(): Grant {
    return Grant.custom(this.record.permissions);
  }

  toJSON(): TPrivilegeRecord {
    return { ...this.record };
  }
}
