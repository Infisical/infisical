import { randomUUID } from "node:crypto";

import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";

import { Privilege } from "../../models/privilege";
import { buildAccessControl } from "../../testing/build-access-control";
import { InMemoryGrantStore } from "../../testing/in-memory-grant-store";
import { InMemoryPrivilegeStore } from "../../testing/in-memory-privilege-store";
import { TActorPrivilegeScope } from "../dependencies";
import { PrivilegeGrantsDeletedEvent } from "../helpers/privilege-events";
import { PrivilegeService } from "./service";

const readSecrets = [{ subject: "secrets", action: ["read"] }];

// Serves the pre-write copy until a read asks for the primary.
class LaggingReplicaPrivilegeStore extends InMemoryPrivilegeStore {
  private readonly stale = new Map<string, Privilege>();

  freeze(privilege: Privilege): void {
    this.stale.set(privilege.id, Privilege.restore(structuredClone(privilege.toJSON())));
  }

  async findForActor(
    input: TActorPrivilegeScope & ({ id: string } | { name: string }) & { includeFolderGrants?: boolean },
    options?: TReadOptions
  ) {
    const stale = "id" in input ? this.stale.get(input.id) : undefined;
    if (stale && options?.readFrom !== ReadFrom.Primary) return Privilege.restore(structuredClone(stale.toJSON()));
    return super.findForActor(input);
  }
}

describe("PrivilegeService.changePrivilege", () => {
  test("should keep rules a write just changed when a later rename reads a lagging replica", async () => {
    // Setup
    const store = new LaggingReplicaPrivilegeStore(new InMemoryGrantStore());
    const accessControl = buildAccessControl();
    const privilegeService = new PrivilegeService(
      store,
      accessControl.transactionRunner,
      accessControl.eventEmitterService
    );
    const scope = { projectId: randomUUID(), actor: Actor.user(randomUUID()) };
    const privilege = await privilegeService.createPrivilege({
      ...scope,
      name: "reader",
      rules: readSecrets,
      isTemporary: false
    });
    store.freeze(privilege);
    await privilegeService.changePrivilege({ ...scope, privilegeId: privilege.id, changes: { rules: [] } });

    // Action
    const renamed = await privilegeService.changePrivilege({
      ...scope,
      privilegeId: privilege.id,
      changes: { name: "renamed" }
    });

    // Assert
    expect(renamed.unpackedRules()).toEqual([]);
    expect(renamed.name).toBe("renamed");
  });
});

describe("PrivilegeService.deletePrivilege", () => {
  const seed = async (grantId: string | null) => {
    const accessControl = buildAccessControl();
    const scope = { projectId: randomUUID(), actor: Actor.user(randomUUID()) };
    const created = await accessControl.privilegeService.createPrivilege({
      ...scope,
      name: "reader",
      rules: readSecrets,
      isTemporary: false
    });
    const privilege = await accessControl.privilegeStore.save(Privilege.restore({ ...created.toJSON(), grantId }));
    return { accessControl, scope, privilege };
  };

  test("should report the approval grant behind a deleted privilege", async () => {
    // Setup
    const grantId = randomUUID();
    const { accessControl, scope, privilege } = await seed(grantId);

    // Action
    await accessControl.privilegeService.deletePrivilege({ ...scope, privilegeId: privilege.id });

    // Assert
    expect(accessControl.eventEmitterService.emitted.map((event) => [event.type, event.data])).toEqual([
      [PrivilegeGrantsDeletedEvent.type, { grantIds: [grantId] }]
    ]);
  });

  test("should emit nothing for a privilege no grant created", async () => {
    // Setup
    const { accessControl, scope, privilege } = await seed(null);

    // Action
    await accessControl.privilegeService.deletePrivilege({ ...scope, privilegeId: privilege.id });

    // Assert
    expect(accessControl.eventEmitterService.emitted).toEqual([]);
  });
});
