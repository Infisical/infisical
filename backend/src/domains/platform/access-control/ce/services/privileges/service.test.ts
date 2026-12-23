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

  describe("count cap", () => {
    const capOfOne = {
      assertWithin: (used: number) => {
        if (used + 1 > 1) throw new Error("cap reached");
      }
    };
    const twoHoursAgo = () => new Date(Date.now() - 2 * 60 * 60 * 1000);

    const build = async () => {
      const store = new InMemoryPrivilegeStore(new InMemoryGrantStore());
      const privilegeService = new PrivilegeService(store, buildAccessControl().transactionRunner);
      const scope = { projectId: randomUUID(), actor: Actor.user(randomUUID()) };
      const expired = await privilegeService.createPrivilege({
        ...scope,
        name: "expired",
        rules: readSecrets,
        isTemporary: true,
        temporaryRange: "1h",
        temporaryAccessStartTime: twoHoursAgo()
      });
      await privilegeService.createPrivilege({ ...scope, name: "live", rules: readSecrets, isTemporary: false });
      return { privilegeService, scope, expired };
    };

    test("should refuse bringing an expired privilege back when the cap is reached", async () => {
      // Setup
      const { privilegeService, scope, expired } = await build();

      // Action
      const result = privilegeService.changePrivilege({
        ...scope,
        privilegeId: expired.id,
        changes: { isTemporary: false },
        countCap: capOfOne
      });

      // Assert
      await expect(result).rejects.toThrow("cap reached");
      const stored = await privilegeService.getPrivilege({ ...scope, privilegeId: expired.id });
      expect(stored.isTemporary).toBe(true);
    });

    test("should let a change that leaves the privilege expired through at the cap", async () => {
      // Setup
      const { privilegeService, scope, expired } = await build();

      // Action
      const renamed = await privilegeService.changePrivilege({
        ...scope,
        privilegeId: expired.id,
        changes: { name: "renamed", temporaryAccessStartTime: twoHoursAgo() },
        countCap: capOfOne
      });

      // Assert
      expect(renamed.name).toBe("renamed");
    });
  });
});
