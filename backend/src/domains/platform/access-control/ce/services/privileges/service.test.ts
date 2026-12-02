import { randomUUID } from "node:crypto";

import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";

import { Privilege } from "../../models/privilege";
import { buildAccessControl } from "../../testing/build-access-control";
import { InMemoryGrantStore } from "../../testing/in-memory-grant-store";
import { InMemoryPrivilegeStore } from "../../testing/in-memory-privilege-store";
import { TActorPrivilegeScope } from "../dependencies";
import { PrivilegeService } from "./service";

const readSecrets = [{ subject: "secrets", action: ["read"] }];

// A replica that still serves a privilege as it was before a write, until the read asks for the primary.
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
    const privilegeService = new PrivilegeService(store, buildAccessControl().transactionRunner);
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
