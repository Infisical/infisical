import { DomainError, EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

// Marks a refusal the SCIM router answers in the SCIM error body (RFC 7644 section 3.12) instead of the house
// envelope. Refusals without it (a plan restriction, a group member outside the org) keep the envelope legacy SCIM
// answered them in. scimType and mutability go into the body as given.
export type TScimErrorDetails = { scim: true; scimType?: string; mutability?: string };

export const scimDetails = (extra: { scimType?: string; mutability?: string } = {}): TScimErrorDetails => ({
  scim: true,
  ...extra
});

export const isScimRefusal = (error: unknown): error is DomainError & { details: TScimErrorDetails } =>
  error instanceof DomainError &&
  typeof error.details === "object" &&
  error.details !== null &&
  (error.details as { scim?: unknown }).scim === true;

export const invalidScimFilter = (detail: string, cause?: unknown) =>
  new RuleViolationError({ message: detail, details: scimDetails({ scimType: "invalidFilter" }), cause });

export const scimOrgNotFound = (message: "Organization not found" | "Organization Not Found") =>
  new EntityNotFoundError({ message, details: scimDetails() });

export const scimDisabled = () =>
  new PermissionDeniedError({ message: "SCIM is disabled for the organization", details: scimDetails() });
