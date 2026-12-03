import { PermissionDeniedError } from "@app/domains/lib/errors";
import type { TAuditLogActorRecord, TAuditLogEvent } from "@app/domains/platform/audit-log/ce/module";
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
