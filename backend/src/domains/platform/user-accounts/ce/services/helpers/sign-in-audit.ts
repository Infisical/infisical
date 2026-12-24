import { PermissionDeniedError } from "@app/domains/lib/errors";
import type { TAuditLogActorRecord, TAuditLogEvent } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { TUserPrincipal } from "@app/lib/auth/principal";

// An audit log a sign-in produced, for the router to record: the sign-in has no request actor of its own.
export type TSignInAudit = {
  orgId: string;
  // Whose sign-in it was, for the actor context it is recorded on. Null records it as platform work.
  principal: TUserPrincipal | null;
  actor: TAuditLogActorRecord;
  event: TAuditLogEvent;
  ipAddress?: string;
  userAgent?: string;
};

// A refusal that still has to be audited. The router records the audits, then the error answers as a 403.
export class AuditedSignInRefusal extends PermissionDeniedError {
  constructor(
    props: { message: string; name?: string },
    readonly audits: TSignInAudit[]
  ) {
    super(props);
  }
}

const carriedAudits = new WeakMap<object, TSignInAudit[]>();

// Audits of writes that committed before a sign-in failed, carried on the error for the router to record before it
// answers with the error. The error itself is unchanged, so it still maps to the same response. Audits added here
// happened before any the error already carries.
export const withSignInAudits = <T>(error: T, audits: TSignInAudit[]): T => {
  if (!audits.length || !error || typeof error !== "object") return error;
  carriedAudits.set(error, [...audits, ...(carriedAudits.get(error) ?? [])]);
  return error;
};

export const signInAuditsOf = (error: unknown): TSignInAudit[] => {
  if (!error || typeof error !== "object") return [];
  const carried = carriedAudits.get(error) ?? [];
  return error instanceof AuditedSignInRefusal ? [...carried, ...error.audits] : carried;
};

export const userAuditActor = (
  user: { id: string; username: string; email?: string | null },
  authMethod: AuthMethod
): TAuditLogActorRecord => ({
  type: ActorType.USER,
  metadata: { email: user.email, userId: user.id, username: user.username, authMethod }
});
