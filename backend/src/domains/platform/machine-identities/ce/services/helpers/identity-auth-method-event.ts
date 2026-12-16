import crypto from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TEventInput } from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import {
  IDENTITY_AUTH_METHOD_CHANGED_EVENT,
  IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
  IdentityAuthMethodChange
} from "../../models/identity-events";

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
