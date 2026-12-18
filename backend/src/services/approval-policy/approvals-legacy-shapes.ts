import type { Event } from "@app/ee/services/audit-log/audit-log-types";

// The Approvals module passes the audit event a type builds through as unknown, because it can't import the legacy
// audit log types. This names that shape again for the routes that log it.
export const asAuditEvent = (event: unknown) => event as Event | null;
