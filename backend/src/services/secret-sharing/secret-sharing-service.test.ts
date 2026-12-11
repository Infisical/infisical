import { vi } from "vitest";

import { TSecretSharing } from "@app/db/schemas";
import { crypto } from "@app/lib/crypto/cryptography";
import { NotFoundError, UnauthorizedError } from "@app/lib/errors";
import { SecretSharingAccessType } from "@app/lib/types";

import { secretSharingServiceFactory } from "./secret-sharing-service";
import { SecretSharingType } from "./secret-sharing-types";

const SHARE_ID = "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c";
const ORG_ID = "org-1";
const SUB_ORG_ID = "sub-org-1";
const USER_ID = "user-1";
const USER_EMAIL = "viewer@example.com";

const buildShare = (overrides: Partial<TSecretSharing> = {}) =>
  ({
    id: "share-row-id",
    identifier: Buffer.from(SHARE_ID, "base64url").toString("hex"),
    type: SecretSharingType.Share,
    name: null,
    orgId: ORG_ID,
    userId: USER_ID,
    accessType: SecretSharingAccessType.Organization,
    authorizedEmails: [USER_EMAIL],
    allowExternalEmails: false,
    password: null,
    encryptedSecret: Buffer.from("encrypted"),
    expiresAt: new Date(Date.now() + 3_600_000),
    expiresAfterViews: 3,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  }) as unknown as TSecretSharing;

// accessSharedSecret holds a per-share advisory lock for its whole transaction, so every concurrent viewer of the share
// holds a pool connection while it waits. A query inside the transaction that does not run on the transaction's own
// connection needs a second one, and with enough viewers the pool has none left to give.
const buildService = (share: TSecretSharing) => {
  const tx = { raw: vi.fn().mockResolvedValue(undefined) };
  const state = { inTransaction: false, queriesOffTransaction: [] as string[] };
  const query =
    <T>(name: string, getTx: (...args: unknown[]) => unknown, result: T) =>
    async (...args: unknown[]) => {
      if (state.inTransaction && getTx(...args) !== tx) state.queriesOffTransaction.push(name);
      return result;
    };

  const secretSharingDAL = {
    transaction: vi.fn(async (cb: (trx: unknown) => Promise<unknown>) => {
      state.inTransaction = true;
      try {
        return await cb(tx);
      } finally {
        state.inTransaction = false;
      }
    }),
    findOne: vi.fn(query("secretSharingDAL.findOne", (_filter, trx) => trx, share)),
    updateById: vi.fn(query("secretSharingDAL.updateById", (_id, _data, trx) => trx, undefined)),
    softDeleteById: vi.fn(query("secretSharingDAL.softDeleteById", (_id, trx) => trx, undefined))
  };
  const orgDAL = {
    findOrgById: vi.fn(query("orgDAL.findOrgById", (_id, trx) => trx, { id: ORG_ID, name: "Acme" })),
    findRootOrgDetails: vi.fn(query("orgDAL.findRootOrgDetails", (_id, trx) => trx, { id: ORG_ID })),
    findEffectiveOrgMembership: vi.fn(
      query("orgDAL.findEffectiveOrgMembership", (dto) => (dto as { tx?: unknown }).tx, {
        id: "membership",
        isActive: true
      })
    )
  };
  const userDAL = {
    findById: vi.fn(query("userDAL.findById", (_id, trx) => trx, { id: USER_ID, email: USER_EMAIL }))
  };
  const compareHash = vi.fn(async (plain: unknown) => plain === "correct-password");
  vi.spyOn(crypto, "hashing").mockReturnValue({ compareHash } as unknown as ReturnType<typeof crypto.hashing>);

  const service = secretSharingServiceFactory({
    secretSharingDAL,
    orgDAL,
    userDAL,
    kmsRootKeyService: { decryptWithRootKey: () => () => Buffer.from("plain-secret") },
    orgPermissionService: {},
    orgAssetDAL: {},
    identityDAL: {},
    smtpService: {},
    licenseService: {}
  } as never);

  return { service, state, secretSharingDAL, orgDAL, userDAL, tx };
};

describe("secretSharingService.accessSharedSecret", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("an org share viewed from its own org runs every query on the transaction's connection", async () => {
    const { service, state, orgDAL, userDAL, secretSharingDAL, tx } = buildService(buildShare());

    const result = await service.accessSharedSecret({
      sharedSecretId: SHARE_ID,
      orgId: ORG_ID,
      actorId: USER_ID,
      actor: "user" as never
    });

    expect(result.secretValue).toBe("plain-secret");
    expect(result.orgName).toBe("Acme");
    expect(orgDAL.findOrgById).toHaveBeenCalledWith(ORG_ID, tx);
    expect(userDAL.findById).toHaveBeenCalledWith(USER_ID, tx);
    expect(secretSharingDAL.updateById).toHaveBeenCalledWith(
      "share-row-id",
      expect.objectContaining({ $decr: { expiresAfterViews: 1 } }),
      tx
    );
    expect(state.queriesOffTransaction).toEqual([]);
  });

  test("an org share viewed from another org of the same root checks access on the transaction's connection", async () => {
    const { service, state, orgDAL } = buildService(buildShare({ orgId: SUB_ORG_ID, authorizedEmails: null }));

    await service.accessSharedSecret({
      sharedSecretId: SHARE_ID,
      orgId: ORG_ID,
      actorId: USER_ID,
      actor: "user" as never
    });

    expect(orgDAL.findRootOrgDetails).toHaveBeenCalledTimes(2);
    expect(orgDAL.findEffectiveOrgMembership).toHaveBeenCalledTimes(1);
    expect(state.queriesOffTransaction).toEqual([]);
  });

  test("a user outside the share's authorized emails is refused without using a view", async () => {
    const { service, secretSharingDAL } = buildService(buildShare({ authorizedEmails: ["someone-else@example.com"] }));

    await expect(
      service.accessSharedSecret({
        sharedSecretId: SHARE_ID,
        orgId: ORG_ID,
        actorId: USER_ID,
        actor: "user" as never
      })
    ).rejects.toThrow("You are not authorized to view this secret");

    expect(secretSharingDAL.updateById).not.toHaveBeenCalled();
  });

  test("a wrong password is refused without using a view", async () => {
    const { service, secretSharingDAL } = buildService(buildShare({ password: "stored-hash" }));

    await expect(
      service.accessSharedSecret({
        sharedSecretId: SHARE_ID,
        orgId: ORG_ID,
        actorId: USER_ID,
        actor: "user" as never,
        password: "wrong-password"
      })
    ).rejects.toBeInstanceOf(UnauthorizedError);

    expect(secretSharingDAL.updateById).not.toHaveBeenCalled();
  });

  test("a share with no views left reports the view limit before checking the password", async () => {
    const { service, secretSharingDAL } = buildService(buildShare({ password: "stored-hash", expiresAfterViews: 0 }));

    await expect(
      service.accessSharedSecret({
        sharedSecretId: SHARE_ID,
        orgId: ORG_ID,
        actorId: USER_ID,
        actor: "user" as never,
        password: "wrong-password"
      })
    ).rejects.toBeInstanceOf(NotFoundError);

    expect(secretSharingDAL.updateById).not.toHaveBeenCalled();
  });
});
