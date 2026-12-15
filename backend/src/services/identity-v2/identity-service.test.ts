import knex, { Knex } from "knex";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { AccessScope, ProjectType } from "@app/db/schemas";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";

import { identityV2ServiceFactory } from "./identity-service";
import { TDeleteIdentityV2DTO } from "./identity-types";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => ({})
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// Reassigned per test: the instance admin identities the service under test reads.
let instanceConfigService = new FakeInstanceConfigService();

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const IDENTITY_ID = "identity-1";
const RESOURCE_TYPE = "identity.authentication";

// A sentinel so a test can prove a call joined the service's transaction rather than
// checking out its own connection.
const TX = { sentinel: "tx" } as unknown as Knex;

const buildDto = (): TDeleteIdentityV2DTO =>
  ({
    actor: {
      principal: { type: "user", id: "actor-1" },
      org: { id: ORG_ID, shouldUseNewPrivilegeSystem: true }
    },
    scopeData: { scope: AccessScope.Organization, orgId: ORG_ID },
    selector: { identityId: IDENTITY_ID }
  }) as unknown as TDeleteIdentityV2DTO;

const createService = ({
  existingIdentity = { id: IDENTITY_ID, name: "ident", hasDeleteProtection: false },
  projectType,
  tx = TX
}: { existingIdentity?: Record<string, unknown> | null; projectType?: ProjectType; tx?: Knex } = {}) => {
  const deleteAlertsForDeletedResource = vi.fn().mockResolvedValue(0);
  const licenseService = new FakeLicenseService();
  const identityAccessTokenService = {
    insertIdentityWideRevocationMarker: vi.fn().mockResolvedValue(undefined),
    bumpIdentityRevocationVersion: vi.fn().mockResolvedValue(undefined)
  };

  const identityDAL = {
    findOne: vi.fn().mockResolvedValue(existingIdentity),
    transaction: vi.fn(async (cb: (tx: Knex) => Promise<unknown>) => cb(tx)),
    deleteById: vi.fn().mockResolvedValue({ id: IDENTITY_ID, name: "ident" }),
    updateById: vi.fn().mockResolvedValue({ id: IDENTITY_ID, name: "renamed" })
  };

  const service = identityV2ServiceFactory({
    instanceConfigService,
    identityDAL: identityDAL as never,
    identityMembershipV2DAL: {} as never,
    orgPermissionService: {
      getOrgPermission: vi
        .fn()
        .mockResolvedValue(
          ActorPermission.of({ rules: [{ action: "manage", subject: "all" }], usesNewPrivilegeSystem: true })
        ),
      getOrgPermissionByRoles: vi.fn().mockResolvedValue([])
    } as never,
    secretsPermissionService: {
      getProjectPermissionWithFolderGrants: vi
        .fn()
        .mockResolvedValue(
          ActorPermission.of({ rules: [{ action: "manage", subject: "all" }], usesNewPrivilegeSystem: true })
        )
    } as never,
    projectPermissionService: {
      getProjectPermissionByRoles: vi.fn().mockResolvedValue([])
    } as never,
    licenseService,
    usageMeteringService: new FakeUsageMeteringService(),
    // The delete guards bound the removal against the roles the target identity holds.
    membershipIdentityDAL: {
      getIdentityById: vi.fn().mockResolvedValue({ roles: [] }),
      find: vi.fn().mockResolvedValue([{ id: "identity-membership" }])
    } as never,
    membershipRoleDAL: {} as never,
    identityMetadataDAL: { delete: vi.fn(), insertMany: vi.fn() } as never,
    identityAccessTokenService: identityAccessTokenService as never,
    keyStore: { sortedSetRangeByScore: vi.fn().mockResolvedValue([]) } as never,
    projectDAL: {
      findActorAccessibleProjectIds: vi.fn(),
      findOrgProjectIds: vi.fn(),
      findById: vi.fn().mockResolvedValue(projectType ? { id: PROJECT_ID, type: projectType } : undefined)
    } as never,
    roleDAL: { find: vi.fn() } as never,
    alertService: { deleteAlertsForDeletedResource } as never
  });

  return { service, identityDAL, deleteAlertsForDeletedResource, identityAccessTokenService };
};

describe("deleteIdentity alert cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    instanceConfigService = new FakeInstanceConfigService({ settings: { adminIdentityIds: [] } });
  });

  test("reaps the identity's alerts in every org, in the same transaction as the row delete", async () => {
    const { service, identityDAL, deleteAlertsForDeletedResource } = createService();

    await service.deleteIdentity(buildDto());

    // alerts.resourceId has no FK, and the identity can have been watched from a child org it was
    // invited into, so the reap must not be filtered by the actor's org.
    expect(deleteAlertsForDeletedResource).toHaveBeenCalledTimes(1);
    expect(deleteAlertsForDeletedResource).toHaveBeenCalledWith(
      { resourceType: RESOURCE_TYPE, resourceId: IDENTITY_ID },
      TX
    );
    // Same tx as the row delete: the alerts come back if the delete rolls back.
    expect(identityDAL.deleteById).toHaveBeenCalledWith(IDENTITY_ID, TX);
  });

  test("reaps the alerts of a project scoped identity too", async () => {
    const { service, deleteAlertsForDeletedResource } = createService();

    await service.deleteIdentity({
      ...buildDto(),
      scopeData: { scope: AccessScope.Project, orgId: ORG_ID, projectId: PROJECT_ID }
    });

    expect(deleteAlertsForDeletedResource).toHaveBeenCalledWith(
      { resourceType: RESOURCE_TYPE, resourceId: IDENTITY_ID },
      TX
    );
  });

  test.each([ProjectType.CertificateManager, ProjectType.PAM, ProjectType.AgentVault])(
    "refuses deleting the last project admin identity in %s",
    async (projectType) => {
      const query = knex({ client: "pg" }).queryBuilder();
      vi.spyOn(query, "first").mockResolvedValueOnce({ count: "0" }).mockResolvedValue({ count: "1" });
      const tx = Object.assign(
        vi.fn(() => query),
        { raw: vi.fn().mockResolvedValue(undefined) }
      ) as unknown as Knex;
      const { service, identityDAL, deleteAlertsForDeletedResource } = createService({ projectType, tx });
      await expect(
        service.deleteIdentity({
          ...buildDto(),
          scopeData: { scope: AccessScope.Project, orgId: ORG_ID, projectId: PROJECT_ID }
        })
      ).rejects.toThrow("must keep at least one admin");
      expect(identityDAL.deleteById).not.toHaveBeenCalled();
      expect(deleteAlertsForDeletedResource).not.toHaveBeenCalled();
      expect(query.toSQL().bindings).toContain("identity-membership");
    }
  );

  test("delete protection stops the delete before anything is reaped", async () => {
    const { service, deleteAlertsForDeletedResource } = createService({
      existingIdentity: { id: IDENTITY_ID, name: "ident", hasDeleteProtection: true }
    });

    await expect(service.deleteIdentity(buildDto())).rejects.toThrow(
      "Cannot delete identity while delete protection is enabled"
    );

    expect(deleteAlertsForDeletedResource).not.toHaveBeenCalled();
  });

  test("an identity outside the actor's org is not found, and nothing is reaped", async () => {
    const { service, deleteAlertsForDeletedResource } = createService({ existingIdentity: null });

    await expect(service.deleteIdentity(buildDto())).rejects.toThrow(`Identity with id ${IDENTITY_ID} not found`);

    expect(deleteAlertsForDeletedResource).not.toHaveBeenCalled();
  });
});

describe("instance admin identities are protected on the v2 surface", () => {
  const INSTANCE_ADMIN_ERROR =
    "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges";

  beforeEach(() => {
    vi.clearAllMocks();
    instanceConfigService = new FakeInstanceConfigService({ settings: { adminIdentityIds: [IDENTITY_ID] } });
  });

  test("delete is refused for a non instance admin actor, and nothing is reaped", async () => {
    const { service, identityDAL, deleteAlertsForDeletedResource } = createService();

    await expect(service.deleteIdentity(buildDto())).rejects.toThrow(INSTANCE_ADMIN_ERROR);

    expect(identityDAL.deleteById).not.toHaveBeenCalled();
    expect(deleteAlertsForDeletedResource).not.toHaveBeenCalled();
  });

  test("update is refused for a non instance admin actor", async () => {
    const { service, identityDAL } = createService();

    await expect(service.updateIdentity({ ...buildDto(), data: { name: "renamed" } } as never)).rejects.toThrow(
      INSTANCE_ADMIN_ERROR
    );

    expect(identityDAL.updateById).not.toHaveBeenCalled();
  });

  test("an instance admin actor is allowed through", async () => {
    const { service, identityDAL } = createService();

    await service.deleteIdentity({ ...buildDto(), isActorSuperAdmin: true });

    expect(identityDAL.deleteById).toHaveBeenCalledWith(IDENTITY_ID, TX);
  });

  test("the guard is inert when no instance admin identities are configured", async () => {
    instanceConfigService = new FakeInstanceConfigService({ settings: { adminIdentityIds: [] } });
    const { service, identityDAL } = createService();

    await service.deleteIdentity(buildDto());

    expect(identityDAL.deleteById).toHaveBeenCalledWith(IDENTITY_ID, TX);
  });

  test("an out-of-scope instance admin identity is not found, not refused as privileged", async () => {
    const { service, identityDAL, deleteAlertsForDeletedResource } = createService({ existingIdentity: null });

    await expect(service.deleteIdentity(buildDto())).rejects.toThrow(`Identity with id ${IDENTITY_ID} not found`);

    expect(identityDAL.deleteById).not.toHaveBeenCalled();
    expect(deleteAlertsForDeletedResource).not.toHaveBeenCalled();
  });

  test("an out-of-scope instance admin identity is not found on update either", async () => {
    const { service, identityDAL } = createService({ existingIdentity: null });

    await expect(service.updateIdentity({ ...buildDto(), data: { name: "renamed" } } as never)).rejects.toThrow(
      `Identity with id ${IDENTITY_ID} not found`
    );

    expect(identityDAL.updateById).not.toHaveBeenCalled();
  });
});

describe("updateIdentity name check", () => {
  const SOFT_HYPHEN = String.fromCharCode(0xad);
  const LEGACY_NAME = `ci${SOFT_HYPHEN}bot`;

  beforeEach(() => {
    vi.clearAllMocks();
    instanceConfigService = new FakeInstanceConfigService({ settings: { adminIdentityIds: [] } });
  });

  const update = (service: ReturnType<typeof createService>["service"], data: Record<string, unknown>) =>
    service.updateIdentity({ ...buildDto(), data } as never);

  test("an unchanged name is let through even if it predates the rule", async () => {
    const { service, identityDAL } = createService({
      existingIdentity: { id: IDENTITY_ID, name: LEGACY_NAME, hasDeleteProtection: false }
    });

    await update(service, { name: LEGACY_NAME, hasDeleteProtection: true });

    expect(identityDAL.updateById).toHaveBeenCalledWith(
      IDENTITY_ID,
      { name: LEGACY_NAME, hasDeleteProtection: true },
      TX
    );
  });

  test("a rename to an unsafe name is refused", async () => {
    const { service, identityDAL } = createService();

    await expect(update(service, { name: LEGACY_NAME })).rejects.toThrow(
      "Value cannot contain control, escape, bidirectional or zero-width characters"
    );

    expect(identityDAL.updateById).not.toHaveBeenCalled();
  });

  test("a rename to a safe name goes through", async () => {
    const { service, identityDAL } = createService();

    await update(service, { name: "ci-bot" });

    expect(identityDAL.updateById).toHaveBeenCalledWith(IDENTITY_ID, { name: "ci-bot" }, TX);
  });
});

describe("updateIdentity isDisabled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    instanceConfigService = new FakeInstanceConfigService({ settings: { adminIdentityIds: [] } });
  });

  const update = (service: ReturnType<typeof createService>["service"], data: Record<string, unknown>) =>
    service.updateIdentity({ ...buildDto(), data } as never);

  test("disabling saves the flag, then bumps the token revocation version", async () => {
    const { service, identityDAL, identityAccessTokenService } = createService({
      existingIdentity: { id: IDENTITY_ID, name: "ident", isDisabled: false }
    });

    await update(service, { isDisabled: true });

    expect(identityDAL.updateById).toHaveBeenCalledWith(IDENTITY_ID, { isDisabled: true }, TX);
    expect(identityAccessTokenService.bumpIdentityRevocationVersion).toHaveBeenCalledWith({ identityId: IDENTITY_ID });
    expect(identityDAL.updateById.mock.invocationCallOrder[0]).toBeLessThan(
      identityAccessTokenService.bumpIdentityRevocationVersion.mock.invocationCallOrder[0]
    );
  });

  test("enabling saves false, which a truthiness check would drop, and bumps the version", async () => {
    const { service, identityDAL, identityAccessTokenService } = createService({
      existingIdentity: { id: IDENTITY_ID, name: "ident", isDisabled: true }
    });

    await update(service, { isDisabled: false });

    expect(identityDAL.updateById).toHaveBeenCalledWith(IDENTITY_ID, { isDisabled: false }, TX);
    expect(identityAccessTokenService.bumpIdentityRevocationVersion).toHaveBeenCalledTimes(1);
  });

  test("sending the value the identity already has leaves cached token verdicts alone", async () => {
    const { service, identityAccessTokenService } = createService({
      existingIdentity: { id: IDENTITY_ID, name: "ident", isDisabled: true }
    });

    await update(service, { isDisabled: true });

    expect(identityAccessTokenService.bumpIdentityRevocationVersion).not.toHaveBeenCalled();
  });

  test("an update that leaves isDisabled out does not bump the version", async () => {
    const { service, identityAccessTokenService } = createService();

    await update(service, { name: "ci-bot" });

    expect(identityAccessTokenService.bumpIdentityRevocationVersion).not.toHaveBeenCalled();
  });
});
