import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";

import { identityUaServiceFactory } from "./identity-ua-service";

const config = { isCloud: true, SALT_ROUNDS: 1 };

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => config
}));

vi.mock("@app/lib/crypto/cryptography", () => ({
  crypto: {
    randomBytes: () => Buffer.from("a".repeat(32)),
    hashing: () => ({ createHash: vi.fn().mockResolvedValue("hash") })
  }
}));

vi.mock("../identity/identity-auth-permission-fns", () => ({
  assertIdentityAuthAccessAllowed: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("../super-admin/super-admin-fns", () => ({
  validateIdentityUpdateForSuperAdminPrivileges: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("@app/services/identity/identity-auth-method-events", () => ({
  emitIdentityAuthMethodChanged: vi.fn().mockResolvedValue(undefined),
  IdentityAuthMethodChange: { CredentialAdded: "credential-added" }
}));

const ORG_ID = "org-1";
const IDENTITY_ID = "identity-1";
const UA_ID = "ua-1";
const ACTOR = {
  principal: { type: ActorType.USER, id: "user-1" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const createService = ({ cap, used }: { cap: number | null; used: number }) => {
  const tx = { marker: "tx" };
  const identityUaClientSecretDAL = {
    countActiveByIdentityUaId: vi.fn().mockResolvedValue(used),
    create: vi.fn().mockImplementation((data: Record<string, unknown>) => ({ id: "secret-1", ...data }))
  };
  const service = identityUaServiceFactory({
    identityUaDAL: {
      findOne: vi.fn().mockResolvedValue({ id: UA_ID }),
      transaction: vi.fn().mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(tx))
    },
    identityUaClientSecretDAL,
    membershipIdentityDAL: {
      getIdentityById: vi.fn().mockResolvedValue({
        scopeOrgId: ORG_ID,
        identity: {
          id: IDENTITY_ID,
          orgId: ORG_ID,
          name: "ci-bot",
          projectId: null,
          authMethods: [IdentityAuthMethod.UNIVERSAL_AUTH]
        }
      })
    },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, {
      platformUniversalAuthClientSecretsPerIdentityLimit: cap
    })
  } as unknown as Parameters<typeof identityUaServiceFactory>[0]);

  return { service, identityUaClientSecretDAL, tx };
};

const createSecret = (service: ReturnType<typeof createService>["service"]) =>
  service.createUniversalAuthClientSecret({
    actor: ACTOR,
    identityId: IDENTITY_ID,
    description: "",
    numUsesLimit: 0,
    ttl: 0
  });

describe("createUniversalAuthClientSecret resource limit", () => {
  beforeEach(() => {
    config.isCloud = true;
  });

  test("refuses a client secret past the cap", async () => {
    const { service, identityUaClientSecretDAL } = createService({ cap: 2, used: 2 });

    await expect(createSecret(service)).rejects.toThrow(BadRequestError);
    await expect(createSecret(service)).rejects.toThrow(
      "Machine identity 'ci-bot' already has the maximum of 2 client secrets."
    );
    expect(identityUaClientSecretDAL.create).not.toHaveBeenCalled();
  });

  test("allows a client secret that lands on the cap, counting in the transaction", async () => {
    const { service, identityUaClientSecretDAL, tx } = createService({ cap: 2, used: 1 });

    await expect(createSecret(service)).resolves.toMatchObject({ orgId: ORG_ID });
    expect(identityUaClientSecretDAL.countActiveByIdentityUaId).toHaveBeenCalledWith(UA_ID, tx);
    expect(identityUaClientSecretDAL.create).toHaveBeenCalled();
  });

  test("does not count when the plan has no cap", async () => {
    const { service, identityUaClientSecretDAL } = createService({ cap: null, used: 1000 });

    await expect(createSecret(service)).resolves.toBeDefined();
    expect(identityUaClientSecretDAL.countActiveByIdentityUaId).not.toHaveBeenCalled();
  });

  test("does not count off Infisical Cloud", async () => {
    config.isCloud = false;
    const { service, identityUaClientSecretDAL } = createService({ cap: 1, used: 1000 });

    await expect(createSecret(service)).resolves.toBeDefined();
    expect(identityUaClientSecretDAL.countActiveByIdentityUaId).not.toHaveBeenCalled();
  });
});
