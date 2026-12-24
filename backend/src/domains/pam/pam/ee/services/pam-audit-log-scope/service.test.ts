import { randomUUID } from "node:crypto";

import { PermissionDeniedError } from "@app/domains/lib/errors";

import { FakePamPermissionService } from "../../../ce/testing/fake-pam-permission-service";
import { FakePamProjectRoles } from "../../testing/fake-pam-project-roles";
import { InMemoryPamAccountStore } from "../../testing/in-memory-pam-account-store";
import { pamTestActor } from "../../testing/pam-test-actor";
import { PamAuditLogScopeService } from "./service";

const setup = () => {
  const actor = pamTestActor();
  const projectId = randomUUID();
  const projectRoles = new FakePamProjectRoles();
  const pamPermissionService = new FakePamPermissionService();
  const pamAccountStore = new InMemoryPamAccountStore();
  const scopeService = new PamAuditLogScopeService(
    projectRoles.asProjectPermissionService(),
    pamPermissionService,
    pamAccountStore
  );
  return { actor, projectId, projectRoles, pamPermissionService, pamAccountStore, scopeService };
};

describe("PamAuditLogScopeService.resolveScope", () => {
  test("should scope a member to the accounts it audits, its folders' own logs and the accounts in them", async () => {
    // Setup
    const { actor, projectId, projectRoles, pamPermissionService, pamAccountStore, scopeService } = setup();
    projectRoles.assign(actor.principal.id, projectId, "member");
    const folderId = randomUUID();
    const inFolder = pamAccountStore.addAccount(folderId);
    pamAccountStore.addAccount(randomUUID());
    const audited = randomUUID();
    pamPermissionService
      .assignFolderRole({ actorId: actor.principal.id, folderId, role: "auditor" })
      .assignAccountRole({ actorId: actor.principal.id, accountId: audited, role: "auditor" })
      .assignAccountRole({ actorId: actor.principal.id, accountId: randomUUID(), role: "operator" });

    // Action
    const scope = await scopeService.resolveScope({ actor, projectId });

    // Assert
    expect(scope).toEqual({
      anyOf: [
        { kind: "value", key: "accountId", values: [audited, inFolder] },
        { kind: "value", key: "folderId", values: [folderId], withoutKeys: ["accountId"] }
      ]
    });
  });

  test("should add the logs of no folder or account for the product admin", async () => {
    // Setup
    const { actor, projectId, projectRoles, scopeService } = setup();
    projectRoles.assign(actor.principal.id, projectId, "admin");

    // Action
    const scope = await scopeService.resolveScope({ actor, projectId });

    // Assert
    expect(scope).toEqual({ anyOf: [{ kind: "withoutKeys", keys: ["accountId", "folderId"] }] });
  });

  test("should match no log for a member who audits nothing", async () => {
    // Setup
    const { actor, projectId, projectRoles, scopeService } = setup();
    projectRoles.assign(actor.principal.id, projectId, "member");

    // Action
    const scope = await scopeService.resolveScope({ actor, projectId });

    // Assert
    expect(scope).toEqual({ anyOf: [] });
  });

  test("should refuse an actor outside the PAM project", async () => {
    // Setup
    const { actor, projectId, scopeService } = setup();

    // Action
    const result = scopeService.resolveScope({ actor, projectId });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});
