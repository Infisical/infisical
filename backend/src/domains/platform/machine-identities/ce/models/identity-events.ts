import { z } from "zod";

import { IdentityAuthMethod } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";

// Frozen pre-ADR names: alerts are stored against them and the outbox holds events under them, so they cannot take the
// `com.infisical.<domain>...vN` form EventDefinition builds.
export const IDENTITY_AUTHENTICATION_RESOURCE_TYPE = "identity.authentication";
export const IDENTITY_AUTH_METHOD_CHANGED_EVENT = "identity.authentication.auth-method-changed";

export enum IdentityAuthMethodChange {
  Added = "added",
  Updated = "updated",
  Removed = "removed",
  CredentialAdded = "credential-added",
  CredentialUpdated = "credential-updated",
  CredentialRevoked = "credential-revoked"
}

// The fields the identity credential alert reads; the event also carries the resource envelope (orgId, projectId,
// resourceType, resourceId, targetIds).
export const IdentityAuthMethodChangePayloadSchema = z.object({
  authMethod: z.nativeEnum(IdentityAuthMethod),
  change: z.nativeEnum(IdentityAuthMethodChange),
  actorType: z.nativeEnum(ActorType),
  actorId: z.string().optional(),
  changedAt: z.coerce.date(),
  credentialId: z.string().optional(),
  credentialName: z.string().optional()
});
