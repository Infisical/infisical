import { beforeEach, describe, expect, test, vi } from "vitest";

import { CaStatus, CaType } from "./certificate-authority-enums";
import { certificateAuthorityServiceFactory } from "./certificate-authority-service";

const zerosslUpdate = vi.fn(async () => ({ id: "ca-1" }));

vi.mock("./zerossl/zerossl-certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./zerossl/zerossl-certificate-authority-fns")>()),
  ZeroSslCertificateAuthorityFns: () => ({ updateCertificateAuthority: zerosslUpdate })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const CA_ID = "ca-1";
const PROJECT_ID = "project-1";
const ORG_ID = "org-1";
const CURRENT_CONNECTION_ID = "9b2f0c4e-1d3a-4c5b-8e6f-7a8b9c0d1e2f";
const OTHER_CONNECTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const actor = { org: { id: ORG_ID } } as never;

const hasPendingValidationRequestsForCa = vi.fn();

const buildService = (storedType: CaType = CaType.ZEROSSL) => {
  const ca = {
    id: CA_ID,
    name: "zerossl-ca",
    projectId: PROJECT_ID,
    status: CaStatus.ACTIVE,
    externalCa: { id: "external-1", type: storedType, appConnectionId: CURRENT_CONNECTION_ID }
  };
  return certificateAuthorityServiceFactory({
    certificateAuthorityDAL: {
      primaryNode: vi.fn(),
      findByIdWithAssociatedCa: vi.fn(async () => ca),
      findByNameAndProjectIdWithAssociatedCa: vi.fn(async () => ca)
    },
    projectDAL: { findById: vi.fn(async () => ({ id: PROJECT_ID, orgId: ORG_ID })) },
    projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
    pkiResourcePermissionService: { getResourcePermission: vi.fn(async () => ({ can: () => true, assert: vi.fn() })) },
    pkiResourceAccessService: { grantCreatorFullAccess: vi.fn(), deleteAllResourceGrants: vi.fn() },
    certificateRequestDAL: { hasPendingValidationRequestsForCa }
  } as never);
};

describe("ZeroSSL connection switch", () => {
  beforeEach(() => {
    zerosslUpdate.mockClear();
    hasPendingValidationRequestsForCa.mockReset();
  });

  test("refuses to switch the connection while orders are waiting for validation", async () => {
    hasPendingValidationRequestsForCa.mockResolvedValueOnce(true);

    await expect(
      buildService().updateCertificateAuthority(
        { id: CA_ID, type: CaType.ZEROSSL, configuration: { appConnectionId: OTHER_CONNECTION_ID } } as never,
        actor
      )
    ).rejects.toThrow("only its current ZeroSSL connection can complete them");
    expect(hasPendingValidationRequestsForCa).toHaveBeenCalledWith(CA_ID);
    expect(zerosslUpdate).not.toHaveBeenCalled();
  });

  test("switches the connection when no order is waiting for validation", async () => {
    hasPendingValidationRequestsForCa.mockResolvedValueOnce(false);

    await buildService().updateCertificateAuthority(
      { id: CA_ID, type: CaType.ZEROSSL, configuration: { appConnectionId: OTHER_CONNECTION_ID } } as never,
      actor
    );
    expect(zerosslUpdate).toHaveBeenCalledTimes(1);
  });

  test("keeps the same connection without checking pending orders", async () => {
    await buildService().updateCertificateAuthority(
      {
        id: CA_ID,
        type: CaType.ZEROSSL,
        configuration: { appConnectionId: CURRENT_CONNECTION_ID.toUpperCase() }
      } as never,
      actor
    );
    expect(hasPendingValidationRequestsForCa).not.toHaveBeenCalled();
    expect(zerosslUpdate).toHaveBeenCalledTimes(1);
  });

  test("refuses the same switch through the update-by-name path", async () => {
    hasPendingValidationRequestsForCa.mockResolvedValueOnce(true);

    await expect(
      buildService().deprecatedUpdateCertificateAuthority(
        {
          caName: "zerossl-ca",
          projectId: PROJECT_ID,
          type: CaType.ZEROSSL,
          configuration: { appConnectionId: OTHER_CONNECTION_ID }
        } as never,
        actor
      )
    ).rejects.toThrow("only its current ZeroSSL connection can complete them");
    expect(zerosslUpdate).not.toHaveBeenCalled();
  });

  test("leaves another CA type to the ZeroSSL update's own type check without revealing pending orders", async () => {
    hasPendingValidationRequestsForCa.mockResolvedValue(true);

    await buildService(CaType.DIGICERT).deprecatedUpdateCertificateAuthority(
      {
        caName: "zerossl-ca",
        projectId: PROJECT_ID,
        type: CaType.ZEROSSL,
        configuration: { appConnectionId: OTHER_CONNECTION_ID }
      } as never,
      actor
    );
    expect(hasPendingValidationRequestsForCa).not.toHaveBeenCalled();
    expect(zerosslUpdate).toHaveBeenCalledTimes(1);
  });
});
