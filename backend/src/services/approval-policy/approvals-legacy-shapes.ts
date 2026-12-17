import type { Event } from "@app/ee/services/audit-log/audit-log-types";

import type { TAutoApprovalServiceFactory } from "./auto-approval/auto-approval-service";
import type { TAutoApprovalOutcome } from "./auto-approval/auto-approval-types";

// The Approvals module passes what its legacy ports and types produce through as unknown, because it can't import
// them. These name those shapes again for the routes that return them, until auto-approval moves into the domain.

export type TAutoApprovalInputDetails = Awaited<ReturnType<TAutoApprovalServiceFactory["getInputDetails"]>>;

export type TWithAutoApprovalOutcome<T> = Omit<T, "autoApproval"> & { autoApproval?: TAutoApprovalOutcome };

export const withAutoApprovalOutcome = <T extends { autoApproval?: unknown }>(request: T) =>
  request as TWithAutoApprovalOutcome<T>;

export const asAuditEvent = (event: unknown) => event as Event | null;

export const asAutoApprovalCatalog = (catalog: Promise<unknown>) =>
  catalog as ReturnType<TAutoApprovalServiceFactory["getCatalog"]>;

export const asAutoApprovalOptions = (options: Promise<unknown>) =>
  options as ReturnType<TAutoApprovalServiceFactory["listOptions"]>;
