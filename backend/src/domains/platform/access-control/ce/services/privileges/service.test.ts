import { randomUUID } from "node:crypto";

import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";

import { Privilege } from "../../models/privilege";
import { buildAccessControl } from "../../testing/build-access-control";
import { InMemoryGrantStore } from "../../testing/in-memory-grant-store";
import { InMemoryPrivilegeStore } from "../../testing/in-memory-privilege-store";
import { TActorPrivilegeScope } from "../dependencies";
import { DeletedPrivilegeGrants } from "../helpers/deleted-privilege-grants";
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
    const privilegeService = new PrivilegeService(store, accessControl.transactionRunner, new DeletedPrivilegeGrants());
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
      const privilegeService = new PrivilegeService(
        store,
        buildAccessControl().transactionRunner,
        new DeletedPrivilegeGrants()
      );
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

  test("should report the approval grant behind a deleted privilege in the deleting transaction", async () => {
    // Setup
    const grantId = randomUUID();
    const { accessControl, scope, privilege } = await seed(grantId);

    // Action
    await accessControl.privilegeService.deletePrivilege({ ...scope, privilegeId: privilege.id });

    // Assert
    expect(accessControl.closedPrivilegeGrants).toEqual([[grantId]]);
  });

  test("should report nothing for a privilege no grant created", async () => {
    // Setup
    const { accessControl, scope, privilege } = await seed(null);

    // Action
    await accessControl.privilegeService.deletePrivilege({ ...scope, privilegeId: privilege.id });

    // Assert
    expect(accessControl.closedPrivilegeGrants).toEqual([]);
  });

  test("should keep the privilege when closing its grant fails", async () => {
    // Setup
    const accessControl = buildAccessControl();
    const deletedPrivilegeGrants = new DeletedPrivilegeGrants();
    deletedPrivilegeGrants.register(() => Promise.reject(new Error("grant store down")));
    const privilegeService = new PrivilegeService(
      accessControl.privilegeStore,
      accessControl.transactionRunner,
      deletedPrivilegeGrants
    );
    const scope = { projectId: randomUUID(), actor: Actor.user(randomUUID()) };
    const created = await privilegeService.createPrivilege({
      ...scope,
      name: "reader",
      rules: readSecrets,
      isTemporary: false
    });
    await accessControl.privilegeStore.save(Privilege.restore({ ...created.toJSON(), grantId: randomUUID() }));

    // Action
    const deleting = privilegeService.deletePrivilege({ ...scope, privilegeId: created.id });

    // Assert
    await expect(deleting).rejects.toThrow("grant store down");
    expect(await accessControl.privilegeStore.findById(created.id)).not.toBeNull();
  });

  test("should refuse to delete a granted privilege when no handler is registered", async () => {
    // Setup
    const accessControl = buildAccessControl();
    const privilegeService = new PrivilegeService(
      accessControl.privilegeStore,
      accessControl.transactionRunner,
      new DeletedPrivilegeGrants()
    );
    const scope = { projectId: randomUUID(), actor: Actor.user(randomUUID()) };
    const created = await privilegeService.createPrivilege({
      ...scope,
      name: "reader",
      rules: readSecrets,
      isTemporary: false
    });
    await accessControl.privilegeStore.save(Privilege.restore({ ...created.toJSON(), grantId: randomUUID() }));

    // Action
    const deleting = privilegeService.deletePrivilege({ ...scope, privilegeId: created.id });

    // Assert
    await expect(deleting).rejects.toThrow("No handler for deleted privilege grants is registered");
    expect(await accessControl.privilegeStore.findById(created.id)).not.toBeNull();
  });
});

describe("PrivilegeService.within(tx).createGrantPrivilege", () => {
  test("should store the request's packed rules verbatim with the grant and its window", async () => {
    // Setup
    const accessControl = buildAccessControl();
    const input = {
      projectId: randomUUID(),
      userId: randomUUID(),
      grantId: randomUUID(),
      name: "requested-privilege-abc",
      packedRules: [["read", "secrets"]],
      window: { range: "1h", startsAt: new Date("2026-12-21T10:00:00Z"), endsAt: new Date("2026-12-21T11:00:00Z") }
    };

    // Action
    const created = await accessControl.transactionRunner.run(({ tx }) =>
      accessControl.privilegeService.within(tx).createGrantPrivilege(input)
    );

    // Assert
    const stored = (await accessControl.privilegeStore.findById(created.id))!.toJSON();
    expect(stored).toMatchObject({
      actorUserId: input.userId,
      projectId: input.projectId,
      grantId: input.grantId,
      permissions: input.packedRules,
      isTemporary: true,
      temporaryRange: "1h",
      temporaryAccessStartTime: input.window.startsAt,
      temporaryAccessEndTime: input.window.endsAt
    });
  });

  test("should roll the privilege back with the caller's transaction", async () => {
    // Setup
    const accessControl = buildAccessControl();
    let createdId = "";

    // Action
    const running = accessControl.transactionRunner.run(async ({ tx }) => {
      const created = await accessControl.privilegeService.within(tx).createGrantPrivilege({
        projectId: randomUUID(),
        userId: randomUUID(),
        grantId: randomUUID(),
        name: "requested-privilege-abc",
        packedRules: [],
        window: null
      });
      createdId = created.id;
      throw new Error("approval failed");
    });

    // Assert
    await expect(running).rejects.toThrow("approval failed");
    expect(await accessControl.privilegeStore.findById(createdId)).toBeNull();
  });
});
