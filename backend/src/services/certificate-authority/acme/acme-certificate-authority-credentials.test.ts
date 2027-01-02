import acme from "acme-client";

import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";
import { ConflictError, NotFoundError } from "@app/lib/errors";

import { CaStatus, CaType } from "../certificate-authority-enums";
import { AcmeDnsProvider } from "./acme-certificate-authority-enums";
import { AcmeCertificateAuthorityFns, executeAcmeOrder } from "./acme-certificate-authority-fns";

vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/validator")>()),
  blockLocalAndPrivateIpAddresses: vi.fn().mockResolvedValue(undefined)
}));

const UNCHANGED_CREDENTIAL_SENTINEL = "__INFISICAL_UNCHANGED__";
const CA_ID = "ca-1";
const PROJECT_ID = "project-1";
const CONN_ID = "11111111-1111-4111-8111-111111111111";
const KNEX_TX = { executionPromise: Promise.resolve() };
const PRIMARY_DB = { primary: true };

const encryptBlob = (value: object) => Buffer.from(`enc:${JSON.stringify(value)}`);
const decryptBlob = (blob: Buffer) => {
  const text = blob.toString("utf8");
  if (!text.startsWith("enc:")) throw new Error("credentials were stored without encryption");
  return JSON.parse(text.slice("enc:".length)) as object;
};

const assertProjectKmsKey = (kmsId: string) => {
  if (kmsId !== `kms-${PROJECT_ID}`) throw new Error(`used the KMS key ${kmsId}`);
};
const kmsKeyService = {
  encryptWithKmsKey: vi.fn(async ({ kmsId }: { kmsId: string }) => {
    assertProjectKmsKey(kmsId);
    return async ({ plainText }: { plainText: Buffer }) => ({
      cipherTextBlob: Buffer.from(`enc:${plainText.toString("utf8")}`)
    });
  }),
  decryptWithKmsKey: vi.fn(async ({ kmsId }: { kmsId: string }) => {
    assertProjectKmsKey(kmsId);
    return async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
      Buffer.from(cipherTextBlob.toString("utf8").replace(/^enc:/, ""));
  })
};
const kmsDataKeyService = { getProjectCertificateKmsKeyId: vi.fn(async (projectId: string) => `kms-${projectId}`) };

const configurationInput = (eabHmacKey: string | undefined) => ({
  dnsAppConnectionId: CONN_ID,
  dnsProviderConfig: { provider: AcmeDnsProvider.Route53, hostedZoneId: "zone-1" },
  directoryUrl: "https://acme.example.com/directory",
  accountEmail: "john.smith@example.com",
  eabKid: "kid-1",
  eabHmacKey
});

const caRow = (credentials: Buffer | null, configuredEabHmacKey?: string) => ({
  id: CA_ID,
  name: "acme-ca",
  projectId: PROJECT_ID,
  status: CaStatus.ACTIVE,
  enableDirectIssuance: false,
  hasDeleteProtection: false,
  externalCa: {
    id: "external-1",
    type: CaType.ACME,
    dnsAppConnectionId: CONN_ID,
    credentials,
    configuration: {
      directoryUrl: "https://acme.example.com/directory",
      accountEmail: "john.smith@example.com",
      dnsProvider: AcmeDnsProvider.Route53,
      hostedZoneId: "zone-1",
      eabKid: "kid-1",
      ...(configuredEabHmacKey && { eabHmacKey: configuredEabHmacKey })
    }
  }
});

const buildFns = (stored: Buffer | null) => {
  const externalCertificateAuthorityDAL = {
    create: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue([{}]),
    findOne: vi.fn().mockResolvedValue({ credentials: stored })
  };
  const transactions: object[] = [];
  const transactionResults: Promise<unknown>[] = [];
  const certificateAuthorityDAL = {
    create: vi.fn().mockResolvedValue({ id: CA_ID }),
    findById: vi.fn().mockResolvedValue({ id: CA_ID, projectId: PROJECT_ID }),
    updateById: vi.fn(),
    transaction: vi.fn((cb: (tx: unknown) => Promise<unknown>) => {
      const tx = { ...KNEX_TX };
      transactions.push(tx);
      const result = cb(tx);
      transactionResults.push(result);
      return result;
    }),
    findByIdWithAssociatedCa: vi.fn().mockResolvedValue(caRow(stored)),
    primaryNode: vi.fn().mockReturnValue(PRIMARY_DB)
  };
  const fns = AcmeCertificateAuthorityFns({
    connectionAccessService: {
      findById: vi.fn().mockResolvedValue({ id: CONN_ID, app: AppConnectionProvider.AWS }),
      connectForProject: vi.fn().mockResolvedValue(undefined)
    },
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    kmsKeyService,
    kmsDataKeyService
  } as unknown as Parameters<typeof AcmeCertificateAuthorityFns>[0]);
  return { fns, certificateAuthorityDAL, externalCertificateAuthorityDAL, transactions, transactionResults };
};

const credentialWrites = (update: ReturnType<typeof vi.fn>) =>
  update.mock.calls
    .filter(([, data]) => "credentials" in (data as object))
    .map(([filter, data, tx]) => {
      const { credentials } = data as { credentials: Buffer | null };
      return {
        expectedStored: (filter as { credentials: Buffer | null }).credentials,
        written: credentials && decryptBlob(credentials),
        tx: tx as unknown
      };
    });

describe("ACME EAB HMAC key storage", () => {
  beforeEach(() => {
    vi.spyOn(crypto, "isFipsModeEnabled").mockReturnValue(false);
  });

  test("create stores the EAB key encrypted in credentials and not in configuration", async () => {
    const { fns, externalCertificateAuthorityDAL } = buildFns(null);

    await fns.createCertificateAuthority({
      name: "acme-ca",
      projectId: PROJECT_ID,
      status: CaStatus.ACTIVE,
      configuration: configurationInput("hmac-secret"),
      actor: {} as Parameters<typeof fns.createCertificateAuthority>[0]["actor"],
      grantCreatorAccess: vi.fn()
    });

    const [inserted] = externalCertificateAuthorityDAL.create.mock.calls[0] as [
      { credentials: Buffer; configuration: Record<string, unknown> }
    ];
    expect(inserted.configuration).not.toHaveProperty("eabHmacKey");
    expect(inserted.credentials.toString("utf8")).not.toBe("hmac-secret");
    expect(decryptBlob(inserted.credentials)).toEqual({ eabHmacKey: "hmac-secret" });
  });

  test.each([
    {
      eabHmacKey: undefined,
      stored: { accountKey: "account", eabHmacKey: "old-secret" },
      expected: [{ accountKey: "account", eabHmacKey: "old-secret" }]
    },
    {
      eabHmacKey: UNCHANGED_CREDENTIAL_SENTINEL,
      stored: { accountKey: "account", eabHmacKey: "old-secret" },
      expected: [{ accountKey: "account", eabHmacKey: "old-secret" }]
    },
    {
      eabHmacKey: "",
      stored: { accountKey: "account", eabHmacKey: "old-secret" },
      expected: [{ accountKey: "account" }]
    },
    { eabHmacKey: "", stored: { eabHmacKey: "old-secret" }, expected: [null] },
    {
      eabHmacKey: "new-secret",
      stored: { accountKey: "account", eabHmacKey: "old-secret" },
      expected: [{ accountKey: "account", eabHmacKey: "new-secret" }]
    }
  ])("update with eabHmacKey=$eabHmacKey over $stored writes $expected", async ({ eabHmacKey, stored, expected }) => {
    const storedBlob = encryptBlob(stored);
    const { fns, externalCertificateAuthorityDAL } = buildFns(storedBlob);

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: configurationInput(eabHmacKey),
      actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
    });

    const configurationWrites = externalCertificateAuthorityDAL.update.mock.calls
      .map(([, data]) => data as { configuration?: Record<string, unknown> })
      .filter((data) => data.configuration);
    expect(configurationWrites).toHaveLength(1);
    expect(configurationWrites[0].configuration).not.toHaveProperty("eabHmacKey");
    expect(credentialWrites(externalCertificateAuthorityDAL.update)).toEqual(
      expected.map((written) => ({ expectedStored: storedBlob, written, tx: KNEX_TX }))
    );
  });

  test("update with the key unchanged writes the stored credentials back as they are", async () => {
    const storedBlob = encryptBlob({ accountKey: "account", eabHmacKey: "old-secret" });
    const { fns, externalCertificateAuthorityDAL } = buildFns(storedBlob);
    kmsKeyService.encryptWithKmsKey.mockClear();

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: configurationInput(UNCHANGED_CREDENTIAL_SENTINEL),
      actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
    });

    const [write] = externalCertificateAuthorityDAL.update.mock.calls.filter(([, data]) => "credentials" in data);
    expect((write[1] as { credentials: Buffer }).credentials).toBe(storedBlob);
    expect(kmsKeyService.encryptWithKmsKey).not.toHaveBeenCalled();
  });

  test("update of a CA with no credentials and no EAB key does not need the certificate KMS key", async () => {
    const { fns, externalCertificateAuthorityDAL } = buildFns(null);
    kmsDataKeyService.getProjectCertificateKmsKeyId.mockRejectedValueOnce(new Error("KMS unavailable"));

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: configurationInput(undefined),
      actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
    });

    expect(credentialWrites(externalCertificateAuthorityDAL.update)).toEqual([
      { expectedStored: null, written: null, tx: KNEX_TX }
    ]);
    kmsDataKeyService.getProjectCertificateKmsKeyId.mockReset();
    kmsDataKeyService.getProjectCertificateKmsKeyId.mockImplementation(async (projectId: string) => `kms-${projectId}`);
  });

  test("update saves nothing until its credentials write lands, then retries from the primary", async () => {
    const stored = encryptBlob({ eabHmacKey: "old-secret" });
    const changed = encryptBlob({ eabHmacKey: "old-secret", accountKey: "account" });
    const { fns, certificateAuthorityDAL, externalCertificateAuthorityDAL, transactions } = buildFns(stored);
    externalCertificateAuthorityDAL.update.mockResolvedValueOnce([]).mockResolvedValue([{}]);
    externalCertificateAuthorityDAL.findOne.mockResolvedValueOnce({ credentials: stored }).mockResolvedValue({
      credentials: changed
    });

    await fns.updateCertificateAuthority({
      id: CA_ID,
      status: CaStatus.DISABLED,
      configuration: configurationInput("new-secret"),
      actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
    });

    expect(certificateAuthorityDAL.updateById).toHaveBeenCalledTimes(1);
    expect(certificateAuthorityDAL.updateById.mock.lastCall?.[2]).toBe(transactions[1]);
    const { calls } = externalCertificateAuthorityDAL.update.mock;
    expect(calls.map(([, data]) => Object.keys(data as object))).toEqual([
      ["credentials"],
      ["credentials"],
      ["dnsAppConnectionId", "configuration"]
    ]);
    expect(transactions).toHaveLength(2);
    expect(calls[0][2]).toBe(transactions[0]);
    expect(calls[1][2]).toBe(transactions[1]);
    expect(calls[2][2]).toBe(transactions[1]);
    expect(certificateAuthorityDAL.findByIdWithAssociatedCa.mock.lastCall).toEqual([CA_ID, transactions[1]]);
    expect(certificateAuthorityDAL.findByIdWithAssociatedCa.mock.lastCall?.[1]).toBe(transactions[1]);
    expect(credentialWrites(externalCertificateAuthorityDAL.update)[1]).toEqual({
      expectedStored: changed,
      written: { eabHmacKey: "new-secret", accountKey: "account" },
      tx: KNEX_TX
    });
    expect(externalCertificateAuthorityDAL.findOne.mock.calls[1][1]).toBe(PRIMARY_DB);
  });

  test("update with the key unchanged moves a key an old version saved in configuration into credentials", async () => {
    const storedBlob = encryptBlob({ accountKey: "account", eabHmacKey: "old-secret" });
    const { fns, externalCertificateAuthorityDAL } = buildFns(storedBlob);
    externalCertificateAuthorityDAL.findOne.mockResolvedValue({
      credentials: storedBlob,
      configuration: { eabKid: "kid-1", eabHmacKey: "saved-by-old-pod" }
    });

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: configurationInput(UNCHANGED_CREDENTIAL_SENTINEL),
      actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
    });

    const configurationWrites = externalCertificateAuthorityDAL.update.mock.calls
      .map(([, data]) => data as { configuration?: Record<string, unknown> })
      .filter((data) => data.configuration);
    expect(configurationWrites[0].configuration).not.toHaveProperty("eabHmacKey");
    expect(credentialWrites(externalCertificateAuthorityDAL.update)).toEqual([
      { expectedStored: storedBlob, written: { accountKey: "account", eabHmacKey: "saved-by-old-pod" }, tx: KNEX_TX }
    ]);
  });

  test("update that loses its credentials write to a new key does not move an old version's key over it", async () => {
    const storedBlob = encryptBlob({ accountKey: "account", eabHmacKey: "old-secret" });
    const editedBlob = encryptBlob({ accountKey: "account", eabHmacKey: "newer-secret" });
    const { fns, externalCertificateAuthorityDAL } = buildFns(storedBlob);
    externalCertificateAuthorityDAL.update.mockResolvedValueOnce([]).mockResolvedValue([{}]);
    externalCertificateAuthorityDAL.findOne
      .mockResolvedValueOnce({
        credentials: storedBlob,
        configuration: { eabKid: "kid-1", eabHmacKey: "saved-by-old-pod" }
      })
      .mockResolvedValue({ credentials: editedBlob, configuration: { eabKid: "kid-1" } });

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: configurationInput(UNCHANGED_CREDENTIAL_SENTINEL),
      actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
    });

    expect(credentialWrites(externalCertificateAuthorityDAL.update)[1]).toEqual({
      expectedStored: editedBlob,
      written: { accountKey: "account", eabHmacKey: "newer-secret" },
      tx: KNEX_TX
    });
  });

  test("update does not move an old version's key that another request cleared before its credentials write", async () => {
    const { fns, externalCertificateAuthorityDAL, transactions, transactionResults } = buildFns(null);
    externalCertificateAuthorityDAL.findOne
      .mockResolvedValueOnce({ credentials: null, configuration: { eabKid: "kid-1", eabHmacKey: "saved-by-old-pod" } })
      .mockResolvedValue({ credentials: null, configuration: { eabKid: "kid-1" } });

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: configurationInput(undefined),
      actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
    });

    await expect(transactionResults[0]).rejects.toThrow();
    expect(externalCertificateAuthorityDAL.findOne.mock.calls[0][1]).toBe(PRIMARY_DB);
    expect(externalCertificateAuthorityDAL.findOne.mock.calls[1][1]).toBe(transactions[0]);
    expect(credentialWrites(externalCertificateAuthorityDAL.update)).toEqual([
      { expectedStored: null, written: { eabHmacKey: "saved-by-old-pod" }, tx: KNEX_TX },
      { expectedStored: null, written: null, tx: KNEX_TX }
    ]);
  });

  test("update with the key unchanged returns a conflict when another request changed the EAB key ID", async () => {
    const storedBlob = encryptBlob({ accountKey: "account", eabHmacKey: "old-secret" });
    const rotatedBlob = encryptBlob({ accountKey: "account", eabHmacKey: "rotated-secret" });
    const { fns, certificateAuthorityDAL, externalCertificateAuthorityDAL } = buildFns(storedBlob);
    externalCertificateAuthorityDAL.update.mockResolvedValueOnce([]).mockResolvedValue([{}]);
    externalCertificateAuthorityDAL.findOne
      .mockResolvedValueOnce({ credentials: storedBlob, configuration: { eabKid: "kid-1" } })
      .mockResolvedValue({ credentials: rotatedBlob, configuration: { eabKid: "kid-2" } });

    await expect(
      fns.updateCertificateAuthority({
        id: CA_ID,
        configuration: configurationInput(UNCHANGED_CREDENTIAL_SENTINEL),
        actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
      })
    ).rejects.toBeInstanceOf(ConflictError);

    expect(credentialWrites(externalCertificateAuthorityDAL.update)).toHaveLength(1);
    expect(certificateAuthorityDAL.findByIdWithAssociatedCa).not.toHaveBeenCalled();
  });

  test("update with the key unchanged rolls back and returns a conflict when the key ID changed before its transaction", async () => {
    const storedBlob = encryptBlob({ accountKey: "account", eabHmacKey: "old-secret" });
    const { fns, externalCertificateAuthorityDAL, transactions, transactionResults } = buildFns(storedBlob);
    externalCertificateAuthorityDAL.findOne
      .mockResolvedValueOnce({ credentials: storedBlob, configuration: { eabKid: "kid-1" } })
      .mockResolvedValue({
        credentials: storedBlob,
        configuration: { eabKid: "kid-2" }
      });

    await expect(
      fns.updateCertificateAuthority({
        id: CA_ID,
        configuration: configurationInput(UNCHANGED_CREDENTIAL_SENTINEL),
        actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
      })
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(transactionResults[0]).rejects.toThrow();
    expect(transactions).toHaveLength(1);
    expect(externalCertificateAuthorityDAL.findOne.mock.calls[1][1]).toBe(transactions[0]);
  });

  test("update gives up with a conflict after three lost credentials writes and saves nothing else", async () => {
    const stored = encryptBlob({ eabHmacKey: "old-secret" });
    const { fns, certificateAuthorityDAL, externalCertificateAuthorityDAL } = buildFns(stored);
    externalCertificateAuthorityDAL.update.mockResolvedValue([]);

    await expect(
      fns.updateCertificateAuthority({
        id: CA_ID,
        status: CaStatus.DISABLED,
        configuration: configurationInput("new-secret"),
        actor: {} as Parameters<typeof fns.updateCertificateAuthority>[0]["actor"]
      })
    ).rejects.toBeInstanceOf(ConflictError);

    expect(credentialWrites(externalCertificateAuthorityDAL.update)).toHaveLength(3);
    expect(
      externalCertificateAuthorityDAL.update.mock.calls.every(([, data]) => "credentials" in (data as object))
    ).toBe(true);
    expect(certificateAuthorityDAL.updateById).not.toHaveBeenCalled();
  });

  const runOrder = async (stored: Buffer, externalCertificateAuthorityDAL: object, configuredEabHmacKey?: string) => {
    const findCa = vi.fn().mockResolvedValue(caRow(stored, configuredEabHmacKey));
    vi.spyOn(acme.crypto, "createPrivateRsaKey").mockResolvedValue(Buffer.from("rsa-key"));
    const clientOptions: acme.ClientOptions[] = [];
    vi.spyOn(acme, "Client").mockImplementation(function captureClient(options: acme.ClientOptions) {
      clientOptions.push(options);
      return {} as acme.Client;
    });

    await expect(
      executeAcmeOrder({ caId: CA_ID, commonName: "example.com", csr: Buffer.from("csr") }, {
        certificateAuthorityDAL: { findByIdWithAssociatedCa: findCa, primaryNode: vi.fn().mockReturnValue(PRIMARY_DB) },
        externalCertificateAuthorityDAL,
        kmsKeyService,
        kmsDataKeyService,
        connectionAccessService: { reveal: vi.fn().mockResolvedValue(null) }
      } as unknown as Parameters<typeof executeAcmeOrder>[1])
    ).rejects.toThrow(NotFoundError);
    expect(findCa).toHaveBeenCalledWith(CA_ID, PRIMARY_DB);
    return clientOptions;
  };
  const NEW_ACCOUNT_KEY = Buffer.from("rsa-key").toString("base64");

  test("an order binds the new ACME account with the decrypted EAB key and keeps it stored", async () => {
    const stored = encryptBlob({ eabHmacKey: "hmac-secret" });
    const externalCertificateAuthorityDAL = { update: vi.fn().mockResolvedValue([{}]), findOne: vi.fn() };

    const clientOptions = await runOrder(stored, externalCertificateAuthorityDAL);

    expect(clientOptions[0].externalAccountBinding).toEqual({ kid: "kid-1", hmacKey: "hmac-secret" });
    expect(credentialWrites(externalCertificateAuthorityDAL.update)).toEqual([
      { expectedStored: stored, written: { eabHmacKey: "hmac-secret", accountKey: NEW_ACCOUNT_KEY }, tx: undefined }
    ]);
  });

  test("an order that loses its credentials write to an edit keeps the edit's key and binds with the one it read", async () => {
    const stored = encryptBlob({ eabHmacKey: "hmac-secret" });
    const edited = encryptBlob({ eabHmacKey: "rotated-secret" });
    const externalCertificateAuthorityDAL = {
      update: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{}]),
      findOne: vi.fn().mockResolvedValue({ credentials: edited })
    };

    const clientOptions = await runOrder(stored, externalCertificateAuthorityDAL);

    expect(clientOptions[0].externalAccountBinding).toEqual({ kid: "kid-1", hmacKey: "hmac-secret" });
    expect(credentialWrites(externalCertificateAuthorityDAL.update)[1]).toEqual({
      expectedStored: edited,
      written: { eabHmacKey: "rotated-secret", accountKey: NEW_ACCOUNT_KEY },
      tx: undefined
    });
    expect(externalCertificateAuthorityDAL.findOne).toHaveBeenCalledWith(
      { caId: CA_ID, type: CaType.ACME },
      PRIMARY_DB
    );
  });

  test("an order binds with a key an old version saved in configuration over the encrypted one", async () => {
    const stored = encryptBlob({ eabHmacKey: "old-secret" });
    const externalCertificateAuthorityDAL = { update: vi.fn().mockResolvedValue([{}]), findOne: vi.fn() };

    const clientOptions = await runOrder(stored, externalCertificateAuthorityDAL, "saved-by-old-pod");

    expect(clientOptions[0].externalAccountBinding).toEqual({ kid: "kid-1", hmacKey: "saved-by-old-pod" });
  });

  test("an order that loses its credentials write to another order uses that order's account key", async () => {
    const stored = encryptBlob({ eabHmacKey: "hmac-secret" });
    const winningAccountKey = Buffer.from("winning-rsa-key").toString("base64");
    const externalCertificateAuthorityDAL = {
      update: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{}]),
      findOne: vi
        .fn()
        .mockResolvedValue({ credentials: encryptBlob({ eabHmacKey: "hmac-secret", accountKey: winningAccountKey }) })
    };

    const clientOptions = await runOrder(stored, externalCertificateAuthorityDAL);

    expect(credentialWrites(externalCertificateAuthorityDAL.update)).toHaveLength(1);
    expect(clientOptions[0].accountKey).toEqual(Buffer.from(winningAccountKey, "base64"));
    expect(clientOptions[0].externalAccountBinding).toEqual({ kid: "kid-1", hmacKey: "hmac-secret" });
  });
});
