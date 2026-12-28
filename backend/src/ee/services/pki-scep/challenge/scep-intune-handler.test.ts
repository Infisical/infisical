/* eslint-disable max-classes-per-file */
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { intuneDelegatedHandler } from "./scep-intune-handler";
import { TScepValidationHandlerDeps } from "./scep-validation-handler-types";

const sendSuccessNotification = vi.fn<(notification: Record<string, unknown>) => Promise<void>>();

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>()),
  MicrosoftEntraTokenResource: { Graph: "graph", Intune: "intune" },
  MicrosoftIntuneClient: class {
    getEntraToken = vi.fn().mockResolvedValue({ accessToken: "token", expiresAt: Date.now() + 3_600_000 });

    discoverScepValidationServiceUri = vi.fn().mockResolvedValue("https://fef.example.manage.microsoft.com/Scep");
  },
  IntuneServiceClient: class {
    sendSuccessNotification = vi.fn((notification: Record<string, unknown>) => sendSuccessNotification(notification));

    sendFailureNotification = vi.fn();

    validateScepRequest = vi.fn();
  }
}));
vi.mock("@peculiar/x509", () => ({
  X509Certificate: vi.fn(function MockX509Certificate() {
    return {
      serialNumber: "aa",
      issuer: "CN=Test",
      notAfter: new Date("2099-01-01T00:00:00.000Z"),
      getThumbprint: vi.fn().mockResolvedValue(new ArrayBuffer(20))
    };
  })
}));

describe("intuneDelegatedHandler.reportIssued", () => {
  test("tags the issued certificate with the connection's org so the revocation sync can download it", async () => {
    const connection = {
      id: "conn-1",
      app: AppConnectionProvider.MicrosoftIntune,
      orgId: "org-1",
      projectId: null,
      updatedAt: new Date()
    };
    const handler = intuneDelegatedHandler({
      connectionAccessService: {
        findById: vi.fn().mockResolvedValue(connection),
        reveal: vi.fn().mockResolvedValue({
          ...connection,
          credentials: { tenantId: "tenant-a", clientId: "c", clientSecret: "s" }
        })
      },
      keyStore: { getItem: vi.fn().mockResolvedValue(null), setItemWithExpiry: vi.fn().mockResolvedValue("OK") },
      kmsDataKeyService: {
        createCipherPairWithDataKey: vi.fn().mockResolvedValue({
          encryptor: () => ({ cipherTextBlob: Buffer.from("x") }),
          decryptor: () => Buffer.from("{}")
        })
      }
    } as unknown as TScepValidationHandlerDeps);

    await handler.reportIssued?.({
      transactionId: "tx-1",
      csrDer: Buffer.from("csr"),
      certificateDer: Buffer.from("cert"),
      validationConnectionId: "conn-1"
    });

    expect(sendSuccessNotification.mock.calls[0][0]).toEqual(expect.objectContaining({ caConfiguration: "org-1" }));
  });
});
