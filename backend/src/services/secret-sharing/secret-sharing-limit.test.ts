import { TActorContext } from "@app/domains/lib/actor-context";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { SecretSharingAccessType } from "@app/lib/types";

import { secretSharingServiceFactory } from "./secret-sharing-service";
import { SecretSharingType } from "./secret-sharing-types";

const config = { isCloud: true, SITE_URL: "https://app.example.com", SALT_ROUNDS: 1 };

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => config
}));

const ORG_ID = "org-1";
const USER_ACTOR = {
  principal: { type: ActorType.USER, id: "user-1" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;
const IDENTITY_ACTOR = {
  principal: { type: ActorType.IDENTITY, id: "identity-1" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const createService = ({ cap, used }: { cap: number | null; used: number }) => {
  const tx = { marker: "tx" };
  const secretSharingDAL = {
    countActiveByActor: vi.fn().mockResolvedValue(used),
    create: vi.fn().mockImplementation((data: Record<string, unknown>) => ({ id: "share-1", ...data })),
    transaction: vi.fn().mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(tx))
  };
  const service = secretSharingServiceFactory({
    orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue({}) },
    secretSharingDAL,
    orgDAL: {
      findRootOrgDetails: vi.fn().mockResolvedValue({ id: ORG_ID, allowSecretSharingOutsideOrganization: true })
    },
    kmsRootKeyService: { encryptWithRootKey: () => (data: Buffer) => data },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, { platformSharedSecretsPerActorLimit: cap })
  } as unknown as Parameters<typeof secretSharingServiceFactory>[0]);
  return { service, secretSharingDAL, tx };
};

const shareSecret = (service: ReturnType<typeof createService>["service"], actor = USER_ACTOR) =>
  service.createSharedSecret({
    actor,
    orgId: ORG_ID,
    secretValue: "value",
    accessType: SecretSharingAccessType.Organization,
    expiresIn: "1d"
  } as Parameters<typeof service.createSharedSecret>[0]);

const requestSecret = (service: ReturnType<typeof createService>["service"]) =>
  service.createSecretRequest({
    actor: USER_ACTOR,
    orgId: ORG_ID,
    accessType: SecretSharingAccessType.Organization,
    expiresIn: "1d"
  });

describe("shared secret resource limit", () => {
  beforeEach(() => {
    config.isCloud = true;
  });

  test("refuses a shared secret past the actor's cap", async () => {
    const { service, secretSharingDAL } = createService({ cap: 10, used: 10 });

    await expect(shareSecret(service)).rejects.toThrow(BadRequestError);
    await expect(shareSecret(service)).rejects.toThrow(
      "You already have the maximum of 10 active shared secrets in this organization."
    );
    expect(secretSharingDAL.create).not.toHaveBeenCalled();
  });

  test("allows a shared secret that lands on the cap, counting the actor's active shares on the primary", async () => {
    const { service, secretSharingDAL, tx } = createService({ cap: 10, used: 9 });

    await expect(shareSecret(service)).resolves.toBeDefined();
    expect(secretSharingDAL.countActiveByActor).toHaveBeenCalledWith(
      { orgId: ORG_ID, type: SecretSharingType.Share, userId: "user-1", identityId: undefined },
      tx
    );
  });

  test("counts a machine identity's shares by identity", async () => {
    const { service, secretSharingDAL, tx } = createService({ cap: 10, used: 0 });

    await shareSecret(service, IDENTITY_ACTOR);
    expect(secretSharingDAL.countActiveByActor).toHaveBeenCalledWith(
      { orgId: ORG_ID, type: SecretSharingType.Share, userId: undefined, identityId: "identity-1" },
      tx
    );
  });

  test("refuses a secret request past the cap, counting requests apart from shares", async () => {
    const { service, secretSharingDAL, tx } = createService({ cap: 3, used: 3 });

    await expect(requestSecret(service)).rejects.toThrow(
      "You already have the maximum of 3 open secret requests in this organization."
    );
    expect(secretSharingDAL.countActiveByActor).toHaveBeenCalledWith(
      { orgId: ORG_ID, type: SecretSharingType.Request, userId: "user-1", identityId: undefined },
      tx
    );
    expect(secretSharingDAL.create).not.toHaveBeenCalled();
  });

  test("does not count when the plan has no cap", async () => {
    const { service, secretSharingDAL } = createService({ cap: null, used: 1000 });

    await expect(shareSecret(service)).resolves.toBeDefined();
    await expect(requestSecret(service)).resolves.toBeDefined();
    expect(secretSharingDAL.countActiveByActor).not.toHaveBeenCalled();
  });
});
