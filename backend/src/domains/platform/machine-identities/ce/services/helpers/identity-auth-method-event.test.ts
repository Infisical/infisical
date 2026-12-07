import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";

import {
  IDENTITY_AUTH_METHOD_CHANGED_EVENT,
  IdentityAuthMethodChange,
  IdentityAuthMethodChangePayloadSchema
} from "../../models/identity-events";
import { buildIdentityAuthMethodChangedEvent } from "./identity-auth-method-event";

describe("buildIdentityAuthMethodChangedEvent", () => {
  test("should build the legacy event envelope and payload", () => {
    // Setup
    const identityId = randomUUID();
    const orgId = randomUUID();
    const projectId = randomUUID();

    // Action
    const event = buildIdentityAuthMethodChangedEvent({
      identity: { id: identityId, projectId },
      orgId,
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      change: IdentityAuthMethodChange.CredentialAdded,
      actorType: ActorType.USER,
      actorId: "user-1",
      credential: { id: "secret-1", name: null }
    });

    // Assert
    expect(event.type).toBe(IDENTITY_AUTH_METHOD_CHANGED_EVENT);
    expect(event.type).toBe("identity.authentication.auth-method-changed");
    expect(event.data).toMatchObject({
      orgId,
      projectId,
      resourceType: "identity.authentication",
      resourceId: identityId,
      targetIds: [identityId],
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      change: "credential-added",
      actorType: ActorType.USER,
      actorId: "user-1",
      credentialId: "secret-1",
      credentialName: undefined
    });
    expect(IdentityAuthMethodChangePayloadSchema.safeParse(event.data).success).toBe(true);
  });

  test("should leave the credential fields out when no credential changed", () => {
    // Setup
    const identityId = randomUUID();

    // Action
    const event = buildIdentityAuthMethodChangedEvent({
      identity: { id: identityId },
      orgId: randomUUID(),
      authMethod: IdentityAuthMethod.AWS_AUTH,
      change: IdentityAuthMethodChange.Removed,
      actorType: ActorType.IDENTITY
    });

    // Assert
    expect(Object.keys(event.data as object)).not.toContain("credentialId");
    expect(Object.keys(event.data as object)).not.toContain("credentialName");
  });
});

describe("IdentityAuthMethodChangePayloadSchema", () => {
  test("should keep the frozen change values and payload fields alerts are stored against", () => {
    // Setup
    const sample = {
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      change: IdentityAuthMethodChange.CredentialRevoked,
      actorType: ActorType.USER,
      changedAt: "2026-01-01T00:00:00.000Z",
      credentialId: "secret-1"
    };

    // Action
    const parsed = IdentityAuthMethodChangePayloadSchema.parse(sample);

    // Assert
    expect(Object.values(IdentityAuthMethodChange)).toEqual([
      "added",
      "updated",
      "removed",
      "credential-added",
      "credential-updated",
      "credential-revoked"
    ]);
    expect(Object.keys(IdentityAuthMethodChangePayloadSchema.shape)).toEqual([
      "authMethod",
      "change",
      "actorType",
      "actorId",
      "changedAt",
      "credentialId",
      "credentialName"
    ]);
    expect(parsed.changedAt).toEqual(new Date("2026-01-01T00:00:00.000Z"));
  });
});
