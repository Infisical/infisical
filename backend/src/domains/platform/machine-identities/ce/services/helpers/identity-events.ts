import crypto from "node:crypto";

import { z } from "zod";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TEventInput } from "@app/domains/platform/events/ce/module";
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

export type TIdentityAuthMethodChangeInput = {
  identity: { id: string; projectId?: string | null };
  // The org of the membership the change was made through.
  orgId: string;
  authMethod: IdentityAuthMethod;
  change: IdentityAuthMethodChange;
  actorType: ActorType;
  actorId?: string;
  credential?: { id: string; name?: string | null };
};

export const buildIdentityAuthMethodChangedEvent = ({
  identity,
  orgId,
  authMethod,
  change,
  actorType,
  actorId,
  credential
}: TIdentityAuthMethodChangeInput): TEventInput => ({
  id: crypto.randomUUID(),
  type: IDENTITY_AUTH_METHOD_CHANGED_EVENT,
  data: {
    orgId,
    projectId: identity.projectId,
    resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
    resourceId: identity.id,
    targetIds: [identity.id],
    authMethod,
    change,
    actorType,
    actorId,
    changedAt: new Date().toISOString(),
    ...(credential ? { credentialId: credential.id, credentialName: credential.name ?? undefined } : {})
  }
});
