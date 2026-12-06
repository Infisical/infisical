import { IdentityAuthMethod } from "@app/db/schemas";
import { IdentityAuthMethodChangePayloadSchema } from "@app/domains/platform/machine-identities/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { emitIdentityAuthMethodChanged, IdentityAuthMethodChange } from "./identity-auth-method-events";

// The auth methods not yet in the Machine Identities domain emit through this helper, and the domain's alert provider
// parses the event at delivery, so this is where the two are checked against each other.
describe("emitIdentityAuthMethodChanged", () => {
  test("should emit a payload the identity credential alert provider parses", async () => {
    // Setup
    const emitted: { targetIds: string[] }[] = [];
    const emitter = {
      emit: async (events: { data: unknown }[]) => {
        emitted.push(...events.map((event) => event.data as { targetIds: string[] }));
      }
    };
    const membership = { identity: { id: "ident-1", projectId: null }, scopeOrgId: "org-1" };

    // Action
    await emitIdentityAuthMethodChanged(
      emitter as never,
      {
        membership,
        authMethod: IdentityAuthMethod.LDAP_AUTH,
        change: IdentityAuthMethodChange.CredentialAdded,
        actor: ActorType.USER,
        actorId: "u1",
        credential: { id: "cs-1", name: null }
      },
      {} as never
    );
    await emitIdentityAuthMethodChanged(
      emitter as never,
      {
        membership,
        authMethod: IdentityAuthMethod.KUBERNETES_AUTH,
        change: IdentityAuthMethodChange.Removed,
        actor: ActorType.PLATFORM
      },
      {} as never
    );

    // Assert
    expect(emitted).toHaveLength(2);
    emitted.forEach((payload) => {
      expect(IdentityAuthMethodChangePayloadSchema.safeParse(payload).success).toBe(true);
      expect(payload.targetIds).toEqual(["ident-1"]);
    });
  });
});
