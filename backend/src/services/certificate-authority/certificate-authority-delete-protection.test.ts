import { describe, expect, test, vi } from "vitest";

import { PkiResourcePermissionActions } from "@app/domains/certificates/cert-manager/ce/module";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { PgSqlLock } from "@app/keystore/keystore";
import { BadRequestError } from "@app/lib/errors";

import { CaStatus, CaType } from "./certificate-authority-enums";
import { deleteCaAndReleaseExternalKey } from "./certificate-authority-fns";
import { certificateAuthorityServiceFactory } from "./certificate-authority-service";

vi.mock("./certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./certificate-authority-fns")>()),
  deleteCaAndReleaseExternalKey: vi.fn(async () => ({}))
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const CA_ID = "ca-1";
const PROJECT_ID = "project-1";
const ORG_ID = "org-1";
const actor = { org: { id: ORG_ID } } as never;

const updateCaById = vi.fn();
const updateInternalCa = vi.fn();
const PRIMARY = { primary: true };
const findCaById = vi.fn();
const findCaByName = vi.fn();

const buildService = (hasDeleteProtection: boolean, { canManageDeleteProtection = true, isExternal = false } = {}) => {
  vi.mocked(deleteCaAndReleaseExternalKey).mockClear();
  updateCaById.mockClear();
  updateInternalCa.mockReset();
  findCaById.mockReset();
  findCaByName.mockReset();
  const ca = {
    id: CA_ID,
    name: "root-ca",
    projectId: PROJECT_ID,
    status: CaStatus.ACTIVE,
    enableDirectIssuance: true,
    hasDeleteProtection,
    internalCa: isExternal ? undefined : { id: "internal-1" },
    externalCa: isExternal ? { id: "external-1", type: CaType.ACME, configuration: {} } : undefined
  };
  updateInternalCa.mockImplementation(async () => ca);

  return certificateAuthorityServiceFactory({
    certificateAuthorityDAL: {
      findByIdWithAssociatedCa: findCaById.mockResolvedValue(ca),
      findByNameAndProjectIdWithAssociatedCa: findCaByName.mockResolvedValue(ca),
      primaryNode: vi.fn(() => PRIMARY),
      findById: vi.fn(async () => ca),
      updateById: updateCaById,
      transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb({}))
    },
    projectDAL: { findById: vi.fn(async () => ({ id: PROJECT_ID, orgId: ORG_ID })) },
    projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
    pkiResourcePermissionService: {
      getResourcePermission: vi.fn(async () => ({
        can: () => true,
        assert: ({ action }: { action: PkiResourcePermissionActions }) => {
          if (action === PkiResourcePermissionActions.ManageDeleteProtection && !canManageDeleteProtection) {
            throw new PermissionDeniedError({ message: "denied" });
          }
        }
      }))
    },
    pkiResourceAccessService: { grantCreatorFullAccess: vi.fn(), deleteAllResourceGrants: vi.fn() },
    certificateProfileDAL: { findByCaId: vi.fn(async () => []) },
    usageMeteringService: { emit: vi.fn() },
    internalCertificateAuthorityService: { updateCaById: updateInternalCa }
  } as never);
};

describe("certificate authority delete protection", () => {
  test("refuses to delete a protected CA and deletes nothing", async () => {
    const service = buildService(true);

    await expect(service.deleteCertificateAuthority({ id: CA_ID, type: CaType.INTERNAL }, actor)).rejects.toThrow(
      BadRequestError
    );
    expect(findCaById).toHaveBeenCalledWith(CA_ID, PRIMARY);
    expect(deleteCaAndReleaseExternalKey).not.toHaveBeenCalled();
  });

  test("refuses to delete a protected CA by name and deletes nothing", async () => {
    const service = buildService(true);

    await expect(
      service.deprecatedDeleteCertificateAuthority(
        { caName: "root-ca", projectId: PROJECT_ID, type: CaType.INTERNAL },
        actor
      )
    ).rejects.toThrow("has delete protection enabled");
    expect(findCaByName).toHaveBeenCalledWith("root-ca", PROJECT_ID, PRIMARY);
    expect(deleteCaAndReleaseExternalKey).not.toHaveBeenCalled();
  });

  test("deletes a CA without protection", async () => {
    const service = buildService(false);

    await service.deleteCertificateAuthority({ id: CA_ID, type: CaType.INTERNAL }, actor);

    expect(deleteCaAndReleaseExternalKey).toHaveBeenCalledTimes(1);
  });

  test("refuses to update an internal CA through another CA type and writes nothing", async () => {
    const service = buildService(false);

    await expect(
      service.updateCertificateAuthority({ id: CA_ID, type: CaType.ACME, hasDeleteProtection: true }, actor)
    ).rejects.toThrow("is not a certificate authority of type 'acme'");
    expect(updateCaById).not.toHaveBeenCalled();
  });
});

describe("updating a CA's delete protection", () => {
  const operator = { canManageDeleteProtection: false };

  test.each([true, false])(
    "does not ask the write to set an internal CA's unchanged protection (%s) for an Operator",
    async (stored) => {
      const service = buildService(stored, operator);

      const updated = await service.updateCertificateAuthority(
        { id: CA_ID, type: CaType.INTERNAL, hasDeleteProtection: stored, name: "renamed" },
        actor
      );

      expect(updateInternalCa).toHaveBeenCalledTimes(1);
      expect(updateInternalCa.mock.calls[0][0]).toMatchObject({ name: "renamed" });
      expect(
        (updateInternalCa.mock.calls[0][0] as { hasDeleteProtection?: boolean }).hasDeleteProtection
      ).toBeUndefined();
      expect(updated.hasDeleteProtection).toBe(stored);
    }
  );

  test.each([true, false])(
    "does not write an external CA's unchanged protection (%s) for an Operator",
    async (stored) => {
      const service = buildService(stored, { ...operator, isExternal: true });

      const updated = await service.updateCertificateAuthority(
        { id: CA_ID, type: CaType.ACME, hasDeleteProtection: stored, name: "renamed" },
        actor
      );

      expect(updateCaById).toHaveBeenCalledTimes(1);
      expect(updateCaById.mock.calls[0][1]).toMatchObject({ name: "renamed" });
      expect((updateCaById.mock.calls[0][1] as { hasDeleteProtection?: boolean }).hasDeleteProtection).toBeUndefined();
      expect(updated.hasDeleteProtection).toBe(stored);
    }
  );

  test.each([false, true])("refuses an Operator who changes the protection (isExternal %s)", async (isExternal) => {
    const service = buildService(false, { ...operator, isExternal });

    await expect(
      service.updateCertificateAuthority(
        { id: CA_ID, type: isExternal ? CaType.ACME : CaType.INTERNAL, hasDeleteProtection: true },
        actor
      )
    ).rejects.toThrow("change its delete protection");
    expect(updateInternalCa).not.toHaveBeenCalled();
    expect(updateCaById).not.toHaveBeenCalled();
  });

  test("writes an internal CA's protection change for an Admin", async () => {
    const service = buildService(false);

    await service.updateCertificateAuthority({ id: CA_ID, type: CaType.INTERNAL, hasDeleteProtection: true }, actor);

    expect(updateInternalCa).toHaveBeenCalledWith(expect.objectContaining({ hasDeleteProtection: true }));
  });

  test("writes an external CA's protection change for an Admin", async () => {
    const service = buildService(false, { isExternal: true });

    await service.updateCertificateAuthority({ id: CA_ID, type: CaType.ACME, hasDeleteProtection: true }, actor);

    expect(updateCaById).toHaveBeenCalledWith(
      CA_ID,
      expect.objectContaining({ hasDeleteProtection: true }),
      expect.anything()
    );
  });

  test("lets an Operator update other fields without the protection flag", async () => {
    const service = buildService(true, { ...operator, isExternal: true });

    await service.updateCertificateAuthority({ id: CA_ID, type: CaType.ACME, status: CaStatus.DISABLED }, actor);

    expect(updateCaById.mock.calls[0][1]).toMatchObject({ status: CaStatus.DISABLED });
    expect((updateCaById.mock.calls[0][1] as { hasDeleteProtection?: boolean }).hasDeleteProtection).toBeUndefined();
  });
});

describe("listing internal certificate authorities", () => {
  test("returns the post-quantum external key id with the classical one", async () => {
    const service = certificateAuthorityServiceFactory({
      certificateAuthorityDAL: {
        findWithAssociatedCa: vi.fn(async () => [
          {
            id: CA_ID,
            name: "root-ca",
            projectId: PROJECT_ID,
            status: CaStatus.ACTIVE,
            enableDirectIssuance: true,
            hasDeleteProtection: false,
            internalCa: { id: "internal-1" }
          }
        ])
      },
      certificateAuthoritySecretDAL: {
        find: vi.fn(async () => [
          {
            caId: CA_ID,
            keySource: "hsm",
            externalKeyId: "classical-key-label",
            postQuantumExternalKeyId: "ml-dsa-key-label"
          }
        ])
      },
      projectPermissionService: {
        getProjectPermission: vi.fn(async () => ({ assert: vi.fn(), toAbility: () => ({ rules: [] }) }))
      },
      pkiResourcePermissionService: {
        getResourcePermission: vi.fn(async () => ({ can: () => true, assert: vi.fn() }))
      },
      pkiResourceAccessService: { grantCreatorFullAccess: vi.fn(), deleteAllResourceGrants: vi.fn() }
    } as never);

    const [ca] = await service.listCertificateAuthoritiesByProjectId(
      { projectId: PROJECT_ID, type: CaType.INTERNAL },
      actor
    );

    expect(ca.configuration).toMatchObject({
      externalKeyId: "classical-key-label",
      postQuantumExternalKeyId: "ml-dsa-key-label"
    });
  });
});

describe("deleteCaAndReleaseExternalKey", () => {
  // sealKnexTransaction accepts only a Knex transaction, which it recognizes by executionPromise.
  const TX = { raw: vi.fn(async () => undefined), executionPromise: Promise.resolve() };
  const OTHER_CA_ID = "5d1c7f2e-8a3b-4c6d-9e0f-1a2b3c4d5e6f";
  const run = async (
    deletedRows: unknown[],
    remainingCa: unknown = { id: CA_ID },
    alerts: { id: string; condition: unknown }[] = [],
    liveCaIds: string[] = []
  ) => {
    const actual = await vi.importActual<typeof import("./certificate-authority-fns")>("./certificate-authority-fns");
    const releaseKeys = vi.fn();
    const deleteCa = vi.fn(async () => deletedRows);
    const findCas = vi.fn(async () => liveCaIds.map((id) => ({ id })));
    const listAlertsForResourceTypeForUpdate = vi.fn(async () => alerts);
    const deleteAlertsByIds = vi.fn(async (ids: string[]) => ids.length);
    const within = vi.fn(() => ({ listAlertsForResourceTypeForUpdate, deleteAlertsByIds }));
    const result = actual.deleteCaAndReleaseExternalKey({
      caId: CA_ID,
      caName: "root-ca",
      projectId: "project-1",
      certificateAuthorityDAL: {
        delete: deleteCa,
        find: findCas,
        findById: vi.fn(async () => remainingCa),
        primaryNode: vi.fn(() => PRIMARY),
        transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(TX))
      },
      certificateAuthoritySecretDAL: { findOne: vi.fn(async () => undefined), primaryNode: vi.fn() },
      caKeySourceService: { describeKey: vi.fn(async () => ({})), prepareKeyReleases: vi.fn(async () => releaseKeys) },
      alertLifecycleService: { within },
      orgId: "org-1",
      pkiResourceAccessService: { deleteAllResourceGrants: vi.fn(async () => undefined) }
    } as never);
    return { result, releaseKeys, deleteCa, findCas, within, listAlertsForResourceTypeForUpdate, deleteAlertsByIds };
  };

  test("refuses when protection was turned on after the check, and keeps the key and the CA's alerts", async () => {
    const { result, releaseKeys, deleteCa, within } = await run([]);

    await expect(result).rejects.toThrow('Certificate authority "root-ca" has delete protection enabled');
    expect(deleteCa).toHaveBeenCalledWith({ id: CA_ID, hasDeleteProtection: false }, TX);
    expect(releaseKeys).not.toHaveBeenCalled();
    expect(within).not.toHaveBeenCalled();
  });

  test("reports a CA another request already deleted as not found and keeps the key", async () => {
    const { result, releaseKeys } = await run([], null);

    await expect(result).rejects.toThrow(`Certificate authority with ID '${CA_ID}' not found`);
    expect(releaseKeys).not.toHaveBeenCalled();
  });

  test("releases the key after the CA row is deleted", async () => {
    const { result, releaseKeys } = await run([{ id: CA_ID }]);

    await result;
    expect(releaseKeys).toHaveBeenCalledTimes(1);
  });

  test("deletes, in the delete transaction, the CA alerts this CA was the last live CA of", async () => {
    const { result, findCas, listAlertsForResourceTypeForUpdate, deleteAlertsByIds } = await run(
      [{ id: CA_ID }],
      undefined,
      [
        { id: "sole", condition: { alertBefore: "30d", caIds: [CA_ID.toUpperCase()] } },
        { id: "other-live", condition: { alertBefore: "30d", caIds: [CA_ID, OTHER_CA_ID] } },
        { id: "unrelated", condition: { alertBefore: "30d", caIds: [OTHER_CA_ID] } }
      ],
      [OTHER_CA_ID]
    );

    await result;
    expect(TX.raw).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock(?)", [
      PgSqlLock.DeleteCertificateAuthority("project-1")
    ]);
    expect(listAlertsForResourceTypeForUpdate).toHaveBeenCalledWith({
      resourceType: "cert-manager.certificate-authority",
      projectId: "project-1"
    });
    expect(findCas).toHaveBeenCalledWith({ projectId: "project-1", $in: { id: [OTHER_CA_ID] } }, { tx: TX });
    expect(deleteAlertsByIds).toHaveBeenCalledWith(["sole"]);
  });
});
